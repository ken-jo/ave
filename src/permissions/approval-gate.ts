import type { CommandRoute } from "../shared/agent-observation.js";
import { logPermissionEvent, permissionLogId } from "../lib/permission-log.js";
import { approvalCardDelivery, approvalPresentationDenial, presentApproval, requireApprovalCardPresenters, UnattendedApprovalPresentationError } from "./approval-presentation.js";
import { ConversationShellRouteChangedError, isIssuedConversationShellRouteCurrent, issuedConversationShellRouteSignal } from "./host-shell-execution-plan-issuance.js";
import { HostExitAbortError, isHostExitAbort } from "../shared/host-exit-abort.js";
import { browserOrigin } from "../shared/browser-tools.js";
import { extensionStartApprovalRows, isBrowserSiteChoice, isExtensionStartChoices, type BrowserSiteChoice, type ExtensionStartChoice } from "../shared/permissions-events.js";
import { aveHome, isAveHomeConfigurationRefused } from "../shared/ave-home.js";
import { isRemoteConnection, isRemoteControllerBoundToSession, isRemoteUserOrigin, refreshRemoteControllerBoundToSession } from "../shared/chat-origin.js";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { bindAnswerConnection, connectionOf, isApprovalRendererUnresponsive, isRemoteSurface, observeApprovalOwnerRelease, registeredSurface, isSurfaceAttached, sameSurface, updateApprovalSurface, type SurfaceRef, type WorkBoardApprovalProject } from "./approval-surface-registry.js";
import { APPROVAL_SETTLED_CHANNEL } from "../contract/app-contract.js";
import { t } from "../i18n/index.js";
import { approvalActionSummary } from "../shared/approval-action-summary.js";
import { resolveConversationTitle } from "../shared/conversation-title.js";
import { stagedOriginForInput } from "../shared/staged-origins.js";
import type { PolicyFile } from "./policy-store.js";
import type { NotificationService } from "../main/notification-service.js";
import type { ToolCategory } from "../tools/types.js";
import type { RiskVerdict } from "./reviewer/risk-classifier.js";
import type { RiskLevel, ToolSource } from "../shared/permission-review-status.js";
import {
  resolveReviewerSandboxCapability,
  type SandboxCapability,
} from "./sandbox-capability.js";
import type { PermissionEvaluationContext } from "./evaluation-context.js";
import { matchesReviewerApprovalBasis, type ReviewerApprovalBasis, type ReviewerDispatchOutcome } from "./permission-manager.js";
import { matchesApprovalRuleBasis, type ApprovalRuleBasis } from "./approval-rule-evidence.js";
import { pendingAnswerDefersAllowSaves, pendingApprovalReasonCode, pendingRuleAsk, spendStandingAnswer, type PermissionQuestion, type StaleAnswerOutcome, type StandingAnswer } from "./pending-answer-policy.js";
import { NO_APPROVER_MESSAGE, permissionFloorCode, SANDBOX_UNAVAILABLE_REASON, type PermissionDecisionRequest } from "./decision-pipeline.js";
import { currentTurnSessionId } from "../tools/agent-observation-context.js";
import { approvalWaitLeftMs, isIssuedToolApprovalWait, withToolApprovalWait, type ToolApprovalWait } from "../tools/executor-ceiling.js";
import { maskSensitiveData } from "../audit/dlp-filter.js";
import { formatApprovalArgs, isExactApprovalText, maskArgsForDisplay, requestedOutputArgsError } from "../shared/approval-args-display.js";
import type { AppControlCardContent, RequestedOutputCardChoice, RequestedOutputCardContent, RequestedOutputCardResolution, RequestedOutputCardView } from "../shared/requested-output-card.js";
import { allowedOnlyAtComputer, pageApprovalCard, type PageApprovalCard } from "./page-approval-card.js";
import type { RequestedOutputApproval, RequestedOutputPage, RequestedOutputResolution, RequestedOutputSlotInvocation } from "./requested-output-approval.js";
import { isIssuedAppControlCardMark, type AppControlCardMark } from "./app-control-card-mark.js";
import type { WorkDecisionAuthority } from "../work-board/work-decision-authority.js";
import { runSessionOf } from "./run-grants.js";
import { canonicalStringify } from "../shared/canonical-json.js";
import { isSessionOnlyApprovalMemoryScope, isUserOwnedSurface, isUserOwnedSurfaceChoice, resolveUserApprovalVerdict, type ApprovalMemory, type UserOwnedSurface, type UserOwnedSurfaceChoice } from "../shared/permissions-events.js";
import { exactRulePassesUnsandboxedShellAsk, isGitBashHostPlan } from "../shared/unsandboxed-shell-ask.js";
import { buildShellRuleApproval, type HostTerminalApprovalBinding } from "./rules/shell-rule-approval.js";
import { isGitBashBuiltinCommand, resolveGitBashExecutable, type GitBashExecutableProof } from "./rules/git-bash-executable.js";
import { captureProjectRuleRootBinding, type ProjectRuleRootBinding } from "./rules/project-rule-files.js";
import type { ShellRuleApproval } from "../shared/permissions-events.js";
import { approvalConversationRoot, captureApprovalWorkingDirectory } from "./user-approval-store.js";
import { matchesPluginReadjudicationBasis, type PluginReadjudicationBasis } from "./plugin-readjudication-evidence.js";
import type { PluginReadjudicationEvidence } from "../shared/permissions-events.js";
import { exactCanonicalStringify } from "../shared/exact-json.js";
import type {
  RemoteControllerAuthority,
  RemoteControllerOrigin,
  TrustOriginWithUnknown,
} from "../shared/chat-origin.js";
import { unansweredCardCloseMs } from "../shared/unanswered-card-close.js";
import { sessionAuthorityWithheld } from "../shared/turn-extension-policy.js";
import type { ApprovalPurposeSuggestion } from "../shared/permission-review-status.js";
import type {
  HostShellExecutionPermitBinding,
  ShellApprovalDirectory,
} from "./host-shell-execution-permit.js";
import { isBrokerGuestRoutePlan, isIssuedExecutionPlan, type ExecutionPlan } from "./execution-router.js";
import {
  getHostShellExecutionPlanAuditProjection,
  isIssuedHostShellExecutionPlanAuditProjection,
  parseHostShellExecutionInput,
  requiresUnsandboxedShellAsk,
  type HostShellExecutionPlanAuditProjection,
} from "./host-shell-execution-plan.js";
import { isCurrentIssuedHostShellExecutionPlan } from "./host-shell-execution-plan-issuance.js";
import type { FloorSessionGrant } from "./permission-manager.js";

import { isWindowsNetworkOrDevicePath } from "../shared/windows-paths/spelling.js";
import { posix, resolve as pathResolve, win32 } from "node:path";
import { caseFoldForMatch, createSensitivePathMatcher, foldCanonicalPathSeparators, protectedControlEntryFor } from "./sensitive-paths.js";
import { type CommandText, gitCommandWords, patternNameTest } from "./command-pattern-names.js";
import { POWERSHELL_DRIVE_REMOVAL_REASON } from "./rules/powershell-exfiltration.js";
import { CLONES_REPOSITORY, CREATES_REPOSITORY, isGitSshRepository, MUTATES_REPOSITORY_SETTINGS, POSSIBLY_PROTECTED_WRITE, UNNAMED_OPERAND, UNRESOLVED_WRITE } from "../tools/shell-path-policy.js";
import { maskGitCommandForApproval } from "../shared/dlp.js";
import { MAX_LITERAL_COMMAND_LENGTH } from "./rules/shell-prefix-values.js";
import { isEgressGrantScope, type EgressGrantNetwork, type EgressGrantScope } from "../shared/egress-grant-scopes.js";
import { admitLocalRoute, isLocalityFailure, judgeOrRefuse, localFs, rethrowLocalityFailure, withLocalityDecision } from "../shared/local-path-io.js";
import { captureShellWorkingDirectoryIdentity, matchesShellWorkingDirectoryIdentity, type ShellWorkingDirectoryIdentity } from "./shell-working-directory-identity.js";
import type { ApprovalPersistenceGuard } from "./approval-persistence-guard.js";
import { HOST_PROVENANCE, RULE_PROVENANCE, type HostProvenance, type RuleProvenance } from "./decision-provenance.js";

// An extension-start card's row ids are host-minted keys, not content: the answers name them (`extensionStartChoices`,
// `extensionStartRow`) and the gate checks those against the ids it offered. A random id can read as a phone or card number,
// so masking one would leave the desk card naming a row the gate never offered, and the desk answer would be refused.
// The rest of each row (its label) is masked as usual. `assertExtensionStartRequestShape` has already checked the rows.
function maskExtensionStartArgsForDisplay(args: unknown, detections: Set<string>): unknown {
  const { starts, ...rest } = args as { starts: readonly Readonly<Record<string, unknown>>[] };
  return {
    ...(maskArgsForDisplay(rest, detections) as Record<string, unknown>),
    starts: starts.map(({ id, ...row }) => ({ id, ...(maskArgsForDisplay(row, detections) as Record<string, unknown>) })),
  };
}

// Only direct, literal words common to both shells. Quotes may enclose a whole word.
// Keep mixed syntax, multiple addresses and all other argument positions on ordinary masking.
function gitRepositoryForCard(command: string): string | undefined {
  if (command.length > MAX_LITERAL_COMMAND_LENGTH || !/^git(?:\.exe)?[ \t]/i.test(command)
    || !command.includes("@") || command.indexOf("@") !== command.lastIndexOf("@")) return undefined;
  const argv = command.split(/[ \t]+/).map(word => word.replace(/^(["'])(.*)\1$/, "$2"));
  if (!argv.every(word => /^[\w./:@=+-]+$/.test(word))) return undefined;
  const index = argv.findIndex(word => word.includes("@"));
  return isGitSshRepository(argv, index) ? argv[index] : undefined;
}

// Exact host consent and the renderer must see the same command. Other surfaces retain ordinary masking.
function maskToolCardArgs(request: ApprovalRequest, detections: Set<string>): unknown {
  const args = request.args;
  if (request.source === "builtin" && request.category === "tool" && request.toolCategory === "shell"
    && (request.kind === undefined || request.kind === "tool") && (request.toolName === "bash" || request.toolName === "powershell")
    && args && typeof args === "object" && !Array.isArray(args) && "command" in args && typeof args.command === "string") {
    const repository = gitRepositoryForCard(args.command);
    if (repository !== undefined) {
      const { command, ...rest } = args;
      const result = maskGitCommandForApproval(command, repository);
      for (const hit of result.detections) detections.add(hit);
      return { command: result.masked, ...(maskArgsForDisplay(rest, detections) as Record<string, unknown>) };
    }
  }
  return maskArgsForDisplay(args, detections);
}

function maskApprovalPurposeForDisplay(
  purpose: ApprovalPurposeSuggestion,
  detections: Set<string>,
): ApprovalPurposeSuggestion {
  const { masked, detections: hits } = maskSensitiveData(purpose.text);
  for (const hit of hits) detections.add(hit);
  return { ...purpose, text: masked };
}

// Permission policy.5 — discriminated kinds for the approval dock. Default `"tool"` is the normal Layer 3 ask; `"out-of-allowed-dir"` is the Layer 1 directory-confirm variant; and `"agent-action"` is a plugin-origin host approval request that does not correspond to a host tool execution.
type ApprovalKind =
  "tool" | "out-of-allowed-dir" | "agent-action" | "egress-host" | "extension-start";

const PROCESS_CWD_CARD_KINDS = {
  "tool": true,
  "out-of-allowed-dir": true,
  "agent-action": false,
  "egress-host": false,
  "extension-start": false,
} satisfies Record<ApprovalKind, boolean>;

// A sandboxed shell invocation asks to reach `host:port`. The person picks how long an allow lasts from `scopes`. Built by `egress-approval.ts`.
interface EgressHostApproval {
  readonly host: string;
  readonly port: number;
  // Offered scopes, narrowest first; the answer must name one of them.
  readonly scopes: readonly EgressGrantScope[];
  // For a local address or a name resolved only by the upstream proxy, the card warns and limits grants to once or the requesting conversation.
  readonly network: EgressGrantNetwork;
  // Asked before the address is known: the card says that a once answer also covers this connection when only the proxy can look the name up.
  readonly mayBeUnchecked?: true;
  // The exact `Network(<host>:<port>)` host rule "Always deny" stores unless edited (owner 2026-10-25), host-derived; null for a destination the rule grammar cannot name (an address literal).
  readonly rule: string | null;
  // A shell call's working directory: where a project host rule is saved. Set only when This project is offered.
  readonly projectCwd?: string;
}

// The operand as the tool call spelled it, plus where it really lands when a link makes the two differ.
export interface ApprovalRequestTarget {
  filePath?: string;
  // Real location in its on-disk spelling (never case-folded). Present only when it differs from `filePath`.
  canonicalPath?: string;
}

// The tree stages whose card reason the renderer words itself; any other stage keeps the host's reason text.
const APPROVAL_REASON_CODES = ["protected-path", "project-escape", "secret-read", "file-write", "shell-analysis-limit", "other-principal"] as const;
// Asks the ordinary card words in the user's language on any target; their host reason is an English audit literal.
const WORDED_ASK_REASON_CODES = ["shell-approval", "network-approval", "external-tool", "exfiltration-guardrail", "manual-rerun", "automation-paused",
  "review-required", "reviewer-human-required", "rule-analysis-ask", "rule-ask", "sandbox-unavailable", "critical-delete", "destination-rule-ask"] as const;

// Codes a request made outside the tool pipeline carries for its card alone: an extension's one-off operation and its host-mediated
// effect. Display data: the card words them in the user's language; no decision, hook input or saved rule reads them.
const HOST_CARD_REASON_CODES = ["plugin-operation", "plugin-effect"] as const;

// The stages that also ask for a shell command; `shellReasons` says what they found.
const SHELL_REASON_CODES = ["protected-path", "project-escape", "secret-read"] as const;

/** Why a shell command asks. `names` are the files or places, when known: at most three, and `more` when there are others.
 * A new repository has its folder as the last name, after the source of a clone. */
export interface ShellAskReason {
  readonly code: "secret-read" | "protected-path" | "uncertain-target" | "repository-clone" | "repository-create" | "drive-removal" | "critical-delete" | "project-escape";
  readonly names?: readonly string[];
  readonly more?: true;
}

type ShellReasonFacts = Pick<PermissionDecisionRequest, "pathFacts" | "floor" | "competingFloor" | "secretRead" | "paths">;

// The decision judges a file pattern under a stand-in name, which no file has to have.
type NameTest = (path: string) => boolean;

const comparable = (path: string): string => path.replace(/[\\/]+/gu, "/");

// The places inside protected entries that the command writes (`.git/hooks`), or the entry when no path spells it. The place that a new repository writes by itself (`ownPlace`) is left out.
function protectedPlaces({ paths, pathFacts }: ShellReasonFacts, real: NameTest, ownPlace: string | undefined): string[] {
  const known = pathFacts?.protectedEntry;
  if (known === undefined) return [];
  const entries = new Set<string>();
  const places = new Set<string>();
  for (const path of paths ?? []) {
    if (path.effect !== "write") continue;
    for (const spelling of [path.lexical, path.canonical]) {
      const entry = protectedControlEntryFor(spelling, (value) => value, { inspectHostFiles: false });
      if (entry === undefined) continue;
      entries.add(entry);
      const parts = entry.split("/");
      const segments = spelling.split(/[\\/]+/u);
      const at = segments.findIndex((_, index) => parts.every((part, offset) => segments[index + offset]?.toLowerCase() === part));
      if (ownPlace !== undefined && segments.join("/") === ownPlace) break;
      const end = at + parts.length + 1;
      places.add(at < 0 ? entry : segments.slice(at, real(segments.slice(0, end).join("/")) ? end : end - 1).filter(Boolean).join("/"));
      break;
    }
  }
  return [...(entries.has(known) ? [] : [known]), ...places];
}

// Matches names only and opens nothing: the decision already judged these paths. No name when none spells what the decision found.
function secretFiles({ paths, pathFacts }: ShellReasonFacts): string[] {
  const matches = createSensitivePathMatcher("read", undefined, (path) => path, { inspectKeyMaterial: false });
  const found = (paths ?? []).filter((path) => path.effect === "read")
    .map((path) => ({ file: path.lexical, patterns: [matches(path.lexical), matches(path.canonical)].filter((pattern) => pattern !== null) }))
    .filter(({ patterns }) => patterns.length > 0);
  return found.some(({ patterns }) => patterns.some((pattern) => pattern === pathFacts?.secretPattern)) ? [...new Set(found.map(({ file }) => file))] : [];
}

/** What the decision found about writes to protected entries: each entry by its list name, and whether a target stayed open. */
export interface ProtectedWriteFacts {
  readonly entries: readonly string[];
  readonly openTarget?: true;
}

// The everyday pattern: in a folder written out below the one the command runs in, with no name that starts with a dot. Bash matches
// no such name with it, unless the command turns that on.
const PLAIN_PATTERN = /^(?:\.\/)?(?:[\p{L}\p{N}_-][\p{L}\p{N}_. -]*\/)*[\p{L}\p{N}_*?-][\p{L}\p{N}_.*? -]*$/u;
const DOT_NAMES_MATCH = /dotglob|GLOBIGNORE/iu;

// What one word of a git command can name: itself, or the value of an option (`--output=x`, `-ox`).
const namedByGitWord = (word: string): string[] => [word, word.slice(word.indexOf("=") + 1), ...(/^-[^-]/u.test(word) ? [word.slice(2)] : [])];

function leavesTargetOpen(reason: string, { command, powerShell }: CommandText, hasGitWords: boolean): boolean {
  if (typeof command !== "string") return true;
  const said = floorReason(reason, true);
  // A repository change names no target here; the words of its git command are judged by themselves.
  if (said?.code !== "uncertain-target") return !hasGitWords;
  const target = said.names?.[0];
  return powerShell === true || target === undefined || target === UNNAMED_OPERAND || !/[*?]/u.test(target) || !PLAIN_PATTERN.test(target) || DOT_NAMES_MATCH.test(command);
}

function protectedWriteFacts({ pathFacts, paths }: ShellReasonFacts, commandText: CommandText = {}): ProtectedWriteFacts | undefined {
  const written = (paths ?? []).filter(({ effect }) => effect === "write")
    // A repository's folder can lie in a protected place itself, which its `.git` would hide.
    .flatMap(({ lexical, canonical }) => [lexical, canonical].flatMap((path) => [path, path.replace(/[\\/]\.git(?:[\\/].*)?$/iu, "")]).map((path) => protectedControlEntryFor(path, (value) => value)));
  const gitWords = gitCommandWords(commandText);
  const named = (gitWords ?? []).flatMap((word) => word === undefined ? [] : namedByGitWord(word)).map((name) => protectedControlEntryFor(name, (value) => value));
  const entries = [...new Set([pathFacts?.protectedEntry, ...written, ...named].filter((entry) => entry !== undefined))];
  const openTarget = gitWords?.includes(undefined) === true || pathFacts?.openWrites?.some((reason) => leavesTargetOpen(reason, commandText, gitWords !== undefined)) === true;
  return entries.length === 0 && !openTarget ? undefined : { entries, ...(openTarget ? { openTarget } : {}) };
}

/** Refusals given on a page that could only refuse, with what kept it from allowing. */
const pageOnlyRefusals = new WeakMap<ApprovalDecision, NonNullable<ReturnType<typeof allowedOnlyAtComputer>>>();

/** What the agent is told after such a refusal; undefined for every other one. */
export function pageOnlyRefusalText(decision: ApprovalDecision, name: string): string | undefined {
  const why = pageOnlyRefusals.get(decision);
  return why && t(why === "open-target" ? "be_executor.approvalPathUnreadable" : "be_executor.approvalOnlyAtComputer", { name });
}

// What a protected-path floor says beyond the places: a drive, a new repository with its folder, or a target it could not resolve.
function floorReason(reason: string, placeKnown: boolean): ShellAskReason | undefined {
  if (reason === POWERSHELL_DRIVE_REMOVAL_REASON) return { code: "drive-removal" };
  const clone = reason.startsWith(CLONES_REPOSITORY) ? /^(.+) into (.+) \(creates its \.git\)$/su.exec(reason.slice(CLONES_REPOSITORY.length)) : null;
  if (clone) return { code: "repository-clone", names: clone.slice(1) };
  if (reason.startsWith(CREATES_REPOSITORY)) return { code: "repository-create", names: [reason.slice(CREATES_REPOSITORY.length)] };
  if (placeKnown && reason.startsWith(MUTATES_REPOSITORY_SETTINGS)) return undefined;
  const prefix = [POSSIBLY_PROTECTED_WRITE, UNRESOLVED_WRITE].find((start) => reason.startsWith(start));
  return { code: "uncertain-target", ...(prefix === undefined ? {} : { names: [reason.slice(prefix.length)] }) };
}

// The floor that asked comes first, then one it hides, then a secret read. The card already words a critical delete that asks by itself.
function shellAskReasons(request: ShellReasonFacts, commandText: CommandText = {}): ShellAskReason[] {
  const reasons: ShellAskReason[] = [];
  const add = (code: ShellAskReason["code"], names: readonly string[] = []) =>
    reasons.push(names.length === 0 ? { code }
      : { code, names: names.slice(0, 3).map((name) => maskSensitiveData(name).masked), ...(names.length > 3 ? { more: true as const } : {}) });
  // Reading a long command takes time, so only a name to check starts it.
  let isPatternName: NameTest | undefined;
  const real: NameTest = (path) => {
    isPatternName ??= patternNameTest(commandText);
    return !isPatternName(comparable(path));
  };
  if (request.competingFloor?.code === "critical-delete") add("critical-delete", [request.competingFloor.reason]);
  for (const floor of [request.floor, request.competingFloor]) {
    if (floor?.code === "project-escape") add("project-escape");
    if (floor?.code !== "protected-path") continue;
    const said = floor.reason === request.pathFacts?.protectedEntry ? undefined : floorReason(floor.reason, request.pathFacts?.protectedEntry !== undefined);
    if (said) add(said.code, said.names);
    const own = said?.code === "repository-clone" ? ".git" : said?.code === "repository-create" ? ".git/hooks" : undefined;
    const places = protectedPlaces(request, real, own && comparable(`${said?.names?.at(-1)}/${own}`));
    if (places.length > 0) add("protected-path", places);
  }
  if (request.secretRead) add("secret-read", secretFiles(request).filter(real));
  return reasons;
}

// File reasons use a target. The analysis-limit reason applies to the entire shell command.
export function approvalReasonFields(
  result: { readonly reasonCode?: string; readonly pipelineRequest?: Pick<PermissionDecisionRequest, "shellAnalysisLimited"> & ShellReasonFacts },
  card: {
    readonly fileTarget: boolean; readonly shell?: boolean; readonly folderCard?: true;
    /** The shell command, read only to choose the names on the card. */
    readonly commandText?: CommandText;
    /** The card states its own external-content provenance (a host-terminal card after external content), so the other-principal code would repeat it. */
    readonly externalContentNote?: boolean;
    /** A user-owned surface review fallback: the ordinary card draws it with the host's reason, as the gate forwards no code for it. */
    readonly surfaceReviewFallback?: boolean;
  },
): Pick<ApprovalRequest, "reasonCode" | "reasonDetail" | "shellReasons" | "shellAnalysisLimited" | "protectedWrite"> {
  const shellReasons = card.shell && result.pipelineRequest ? shellAskReasons(result.pipelineRequest, card.commandText) : [];
  const protectedWrite = result.pipelineRequest && protectedWriteFacts(result.pipelineRequest, card.commandText);
  const displayFacts = {
    ...(protectedWrite === undefined ? {} : { protectedWrite }),
    ...(shellReasons.length === 0 ? {} : { shellReasons }),
    ...(result.pipelineRequest?.shellAnalysisLimited ? { shellAnalysisLimited: true as const } : {}),
  };
  if (result.reasonCode === "shell-analysis-limit") return { ...displayFacts, reasonCode: result.reasonCode };
  // The other-principal floor's host reason is an English audit literal; the code lets the card word it on any card kind.
  const otherPrincipal = result.reasonCode === "other-principal" && card.externalContentNote !== true ? "other-principal" as const : undefined;
  // A specific no-sandbox cause is already a localized sentence; only the generic English fallback is worded.
  const floorReason = result.pipelineRequest?.floor?.reason;
  const specificSandbox = result.reasonCode === "sandbox-unavailable" && floorReason !== undefined && floorReason !== SANDBOX_UNAVAILABLE_REASON;
  const worded = card.folderCard === undefined && card.surfaceReviewFallback !== true && !specificSandbox
    ? WORDED_ASK_REASON_CODES.find((code) => code === result.reasonCode) : undefined;
  if (!card.fileTarget) {
    const code = worded ?? otherPrincipal ?? (card.shell ? SHELL_REASON_CODES.find((entry) => entry === result.reasonCode) : undefined);
    return code === undefined ? displayFacts : { ...displayFacts, reasonCode: code, ...deletedRootDetail(code, result) };
  }
  const reasonCode = APPROVAL_REASON_CODES.find((code) => code === result.reasonCode
    && (card.folderCard === undefined || code === "protected-path" || code === "project-escape")) ?? worded ?? otherPrincipal;
  const facts = result.pipelineRequest?.pathFacts;
  const protectedEntry = reasonCode === "protected-path" ? facts?.protectedEntry : undefined;
  const secretPattern = facts?.secretPattern;
  const deletedRoot = deletedRootDetail(reasonCode, result).reasonDetail?.deletedRoot;
  return {
    ...displayFacts,
    ...(reasonCode === undefined ? {} : { reasonCode }),
    ...(protectedEntry === undefined && secretPattern === undefined && deletedRoot === undefined ? {} : { reasonDetail: {
      ...(protectedEntry === undefined ? {} : { protectedEntry }),
      ...(secretPattern === undefined ? {} : { secretPattern }),
      ...(deletedRoot === undefined ? {} : { deletedRoot }),
    } }),
  };
}

function deletedRootDetail(
  reasonCode: string | undefined, result: { readonly pipelineRequest?: Pick<PermissionDecisionRequest, "pathFacts"> },
): Pick<ApprovalRequest, "reasonDetail"> {
  const deletedRoot = reasonCode === "critical-delete" ? result.pipelineRequest?.pathFacts?.deletedRoot : undefined;
  return deletedRoot === undefined ? {} : { reasonDetail: { deletedRoot } };
}

// A target whose resolved location differs from its spelling carries both; the comparison uses the matcher's own normalization.
export function approvalTargetFor(filePath: string, realPath: string): ApprovalRequestTarget & { filePath: string } {
  const identity = (value: string) => caseFoldForMatch(foldCanonicalPathSeparators(value).normalize("NFC")).replace(/\/+$/u, "");
  return identity(pathResolve(filePath)) === identity(realPath) ? { filePath } : { filePath, canonicalPath: realPath };
}

// A target a link sends elsewhere, and whether that place is outside the project.
export interface LinkedApprovalTarget { readonly filePath: string; readonly canonicalPath: string; readonly outsideProject: boolean }

// On a project-escape card the target is the linked operand that leaves the project; otherwise the first target, with its real location when linked.
export function approvalRequestTarget(
  targetFilePath: string | undefined,
  linkedTargets: readonly LinkedApprovalTarget[],
  reasonCode: string | undefined,
): ApprovalRequestTarget | undefined {
  const linked = (reasonCode === "project-escape" ? linkedTargets.find((target) => target.outsideProject) : undefined)
    ?? linkedTargets.find((target) => target.filePath === targetFilePath);
  if (linked) return { filePath: linked.filePath, canonicalPath: linked.canonicalPath };
  return targetFilePath ? { filePath: targetFilePath } : undefined;
}

/**
 * Whether a built-in `write_file` card writes a file that does not exist yet. Display only (the card's title): nothing
 * decides on it, and the file may appear before the answer (time of check to time of use), so the card never relies on
 * it for overwrite safety. Only "no such file" counts as absent; any other outcome of the check leaves the card with its
 * "change this file" wording. The lookup goes through the locality boundary: a walk that meets a share (a mapped drive,
 * a junction to \\host\share) is refused before anything is opened, so no SMB connection precedes the answer.
 */
export function approvalTargetAbsence(
  toolName: string, source: string, target: ApprovalRequestTarget | undefined, cwd: string, platform: NodeJS.Platform = process.platform,
): Pick<ApprovalRequest, "targetAbsent"> {
  if (source !== "builtin" || toolName !== "write_file" || target?.filePath === undefined) return {};
  // A share or device spelling reaches a card for its policy decision; looking it up would open that namespace before the answer.
  if (isWindowsNetworkOrDevicePath(target.filePath, platform)) return {};
  const path = (platform === "win32" ? win32 : posix).resolve(cwd, target.filePath);
  try {
    return withLocalityDecision(() => {
      const route = admitLocalRoute(path, { platform, projectMissing: true });
      return localFs.lstat(route.verdict) === undefined ? { targetAbsent: true as const } : {};
    });
  } catch (error) {
    // Display only and no decision reads it: a failed drive query leaves the fact unknown (the card keeps its "change"
    // wording) instead of failing the call. Any other failure inside an enclosing failed decision still propagates.
    if (isLocalityFailure(error)) return {};
    rethrowLocalityFailure(error);
    return {};
  }
}

export interface PendingApprovalSummary {
  toolName: string;
  target: string;
}

export interface ApprovalRequest {
  /** Shown on a paired computer: a choice saves the rule as offered, and none is written there. */
  offeredRulesOnly?: true;
  /** Shown on a paired computer for a command that runs without isolation: no allow is saved as a rule there. */
  noSavedAllow?: true;
  /** Shared lossless presentation of a requested workflow output. */
  requestedOutputCard?: RequestedOutputCardContent;
  browserSite?: string;
  // Display-only: the tool call a site request asks about, so the panel can mark that call's page. Never an approval capability.
  toolUseId?: string;
  // Display-only title derived from host-tracked child provenance.
  requestingAgentTitle?: string;
  /** The other computer of the owner whose job asks, from its host-checked authority. Display-only. */
  requestingComputer?: string;
  // Host-derived from the run engine's membership record, present iff a template run's stage session asked: the stage whose approval lane
  // draws this card, and whether "Allow for this run" may be recorded for it (an attended run, and a card that may be remembered for
  // its session). Display-only: the record handler checks the membership and the request again. Never an approval capability.
  runStage?: { readonly stageId: string; readonly stageName: string; readonly runAllowOffered: boolean };
  /** Host-derived delivery route for a workflow stage or its descendants. */
  workBoardProjectApproval?: WorkBoardApprovalProject & { readonly parked: boolean };
  id: string;
  // Display-only code for localizing the permission reason. The gate never reads it from an answer.
  reasonCode?: string;
  /** Display only: the host decision that raised this card is a human-only floor. */
  humanOnlyFloor?: true;
  /** Display only: the bound host decision requires a fresh answer for a manual rerun. */
  manualRerunApproval?: true;
  // Display-only evidence that the shell analysis budget ran out.
  shellAnalysisLimited?: true;
  // Display fact: a built-in write_file target was not there when the card was built, so the card asks to create a file, not change one.
  targetAbsent?: true;
  userOwnedSurface?: UserOwnedSurface;
  userOwnedSurfaceReviewFallback?: true;
  /** The card of a schedule an agent proposes: the project whose files its runs may change when the person leaves the switch on. */
  scheduleFiles?: { readonly project: string };
  // Display-only projection of the host terminal's current-turn provenance; never an approval capability.
  hostTerminalAfterExternalContent?: true;
  // Host-derived: boot refused the home folder, so no remembered answer can be saved and the card answers once with a notice.
  homeFolderRefused?: true;
  category: "tool" | "agent-action";
  // Permission policy.5 — discriminator for the renderer to pick the right card. Defaults to `"tool"` when omitted (backwards-compatible).
  kind?: ApprovalKind;
  // Choices the host will accept for this request.
  allowedChoices?: readonly ApprovalChoice[];
  // Host-derived permission to remember an exact allow for this request.
  persistentAllowAllowed?: boolean;
  // Display-only evidence for the separate human re-adjudication option.
  readjudication?: PluginReadjudicationEvidence;
  // Host-derived: the exact-approval store may record a decision for this request at all (an Always deny included). False for a one-shot request, which the record handler refuses with `one-shot-not-recordable`; the card then offers no remembered choice of that store.
  exactRecordAllowed?: boolean;
  // Canonical scope captured by the host before a remembered decision is shown.
  persistentApprovalCwd?: string;
  // Host-derived command-rule editor context.
  shellRule?: ShellRuleApproval;
  toolName: string;
  // Permission policy category for the invocation shown in the UI.
  toolCategory?: ToolCategory;
  // Layer 5 reviewer verdict when the ask came from auto-review.
  reviewerVerdict?: RiskVerdict;
  // host-computed rule-classifier verdict for an unreviewed shell ask. Grades the dock's remember options in place of the blanket `shell → high`; destructive commands still grade HIGH (once-only).
  ruleVerdict?: RiskVerdict;
  // Single captured tool-call evaluation context shown to the user.
  evaluationContext?: PermissionEvaluationContext;
  // Suggested natural-language purpose shown in the approval dock.
  approvalPurpose?: ApprovalPurposeSuggestion;
  args: unknown;
  reason: string;
  // Host-composed label naming the cross-agent message that was influencing the caller when this ask was raised (`[Sub-Agent: <title>]`), when one was. The same string is already the leading segment of reason, so carrying it structurally discloses nothing new — it just stops the consumers that need the FACT from having to parse it back out of prose. Host-composed and outbound-only: the host writes it, no decision field echoes it back, and it is not part of the signApprovalRequest preimage.
  approvalReasonPrefix?: string;
  source?: ToolSource;
  // Plugin id that issued this approval request, when source === "plugin".
  sourcePluginId?: string;
  // Manifest-declared plugin approval scope for agent-action requests.
  approvalScope?: string;
  createdAt: number;

  requireExplicit: boolean;
  explicitAskRule?: true;
  // Permission policy.5 — Layer 1 directory-confirm payload. Present iff `kind === "out-of-allowed-dir"`. Carries the candidate parent path + adjacency warnings so the renderer can render the auto-suggest UI without re-running validation.
  outOfAllowedDir?: {
    candidatePath: string;
    // Display only: every path of a file tool's call that lies outside, in the spelling of `candidatePath`. The card's sentence
    // reads it to say which side of a move or copy is outside; no decision, rule or answer check does.
    outsidePaths?: readonly string[];
    suggestedParent: string | null;
    currentAllowed: readonly string[];
    adjacencyWarnings: readonly string[];
  };
  // Present iff `kind === "egress-host"`.
  egressHost?: EgressHostApproval;
  // Display-only, on an `extension-start` card: the rows another surface already answered, by row id. The host keeps those answers whatever this card sends for them; the card shows them answered and locked. The card is sent again, under the same id, each time a row is answered.
  extensionStartAnswered?: Readonly<Record<string, ExtensionStartChoice>>;
  // Permission policy.5 — trust origin classification (user-keyboard / plugin-emitted / app-emitted / llm-tool-arg / file-content). Audited; renderer may surface badge.
  trustOrigin?: string;
  // OS-level execution sandbox SOT, surfaced to the approval dock so the user can see whether the tool will run under the OS sandbox (macOS Seatbelt / Linux bwrap) or with no isolation. Captured at request build time by the executor (and by ApprovalGate for non-tool approvals) from detectSandboxCapability; immutable thereafter. Typed as the canonical SandboxCapability (not a structural mirror) to keep the `platform: NodeJS.Platform` enum tight. Mirror declarations in the renderer type SHOULD use the same shape.
  sandboxCapability?: SandboxCapability;
  // Display-only: the MCP server behind this call runs isolated right now. No grading reads it.
  mcpServerIsolated?: true;
  // Renderer-safe, allowlist-only execution substrate snapshot for a host shell action. It intentionally contains no command, CWD, directory scope, approval binding, permit, nonce, or HMAC material.
  executionPlan?: HostShellExecutionPlanAuditProjection;
  readonly commandRoute?: CommandRoute;
  // Actual shell cwd derived from the bound host action; caller values are ignored.
  executionCwd?: string;
  // Sensitive target paths hard-block before the dock and cannot be overridden.
  target?: ApprovalRequestTarget;
  // Display-only: the protected entry (a list name such as `.git`, or `application-home` / `runtime-settings-file`) and the secret pattern the path evidence matched.
  reasonDetail?: { protectedEntry?: string; secretPattern?: string; deletedRoot?: string };
  /** What the decision found about writes to protected entries, whatever reason the card words. A paired page reads it: changes of Ave's settings, and writes to a place nobody can name, are allowed at the computer. */
  protectedWrite?: ProtectedWriteFacts;
  // Display-only, on a shell card: what the command does that made the host ask. Never read for the decision or the risk level.
  shellReasons?: readonly ShellAskReason[];
  // Sensitive-pattern metadata is diagnostic only; requestAndWait owns the authoritative hard block before any dock.
  sensitivePathPattern?: string | null;
  // Cache key for approval record/lookup symmetry. Propagated from executor's approvalCacheKeyFor result so the renderer can record and look up entries using the same key that dispatchReviewer uses. Without this field the renderer receives undefined and the record key mismatches the lookup key → approval cache hit rate 0% for tools like routine_schedule / bash / fs_write.
  approvalCacheKey?: string;
  // What a remembered decision for this request is keyed on: the exact args, or the tool's opted-in target scope. Host-derived; the record IPC refuses a request carrying a policy key without it, and the card states this scope as what "remember" will cover.
  approvalMemory?: ApprovalMemory;
  // Host-owned attribution: the conversation (session) whose turn raised this approval. Side chats and sub-agents block on approval docks while the user is looking at a different conversation, so the dock and the audit trail both need to name the asking conversation. It is set by the host tool path from the session id it already carries; it is never derived from provider output and never accepted from the renderer. Absent only for approval surfaces that genuinely have no conversation (boot-time and plugin agent-action asks). Part of the signApprovalRequest preimage — see that function for why absence is signed as an explicit null.
  sessionId?: string;
  // Confused-deputy defense — random nonce bound to this request. The renderer MUST echo this value back unchanged in the ApprovalDecision. Paired with hmac for integrity.
  nonce?: string;
  // Hex-encoded signApprovalRequest digest over the request's `(id, nonce, toolName, sessionId, args)`. The main process re-derives this from the stored pending entry on receipt of the decision and rejects on mismatch.
  hmac?: string;
}

// Audit attribution for an approval surface that has no conversation.
export const UNATTRIBUTED_APPROVAL_SESSION_ID = "unattributed-approval";

// Fields bound into an approval request's integrity signature.
export interface ApprovalSignatureFields {
  id: string;
  nonce: string;
  toolName: string;
  // Conversation attribution; `undefined` is signed as an explicit null.
  sessionId: string | undefined;
  args: unknown;
  // Host-resolved shell working directory, when the approval binds a shell action.
  executionCwd?: string;
}

// Emit and resolve share canonical JSON signing with explicit null session attribution, preventing delimiter collisions or stripped-attribution equivalence. Keys live only for this gate, so no legacy signature is needed. Host-only origin never transits the renderer; derive the answerer at receipt rather than signing a future choice.
export function signApprovalRequest(
  sessionKey: Buffer,
  fields: ApprovalSignatureFields,
): string {
  const preimage = canonicalStringify({
    id: fields.id,
    nonce: fields.nonce,
    toolName: fields.toolName,
    sessionId: fields.sessionId ?? null,
    args: fields.args,
    executionCwd: fields.executionCwd ?? null,
  });
  return createHmac("sha256", sessionKey).update(preimage).digest("hex");
}

// Input accepted by ApprovalGate.requestAndWait before the host seals nonce/HMAC and derives the renderer-facing `requireExplicit` field. `forceExplicit` is deliberately one-way: callers can only make a prompt stricter than the current policy, never relax it. It is used by execution routes whose substrate requires per-invocation, affirmative consent.
export type ApprovalRequestInput = Omit<
  ApprovalRequest,
  "requireExplicit" | "humanOnlyFloor" | "manualRerunApproval" | "explicitAskRule" | "executionPlan" | "persistentAllowAllowed" | "exactRecordAllowed" | "persistentApprovalCwd" | "shellRule" | "hostTerminalAfterExternalContent" | "homeFolderRefused" | "requestingAgentTitle" | "requestingComputer" | "runStage" | "workBoardProjectApproval" | "readjudication" | "requestedOutputCard"
> & {
  // Host-only: the tool call this card asks about. Its accepted answer is bound to it and never sent to the renderer.
  readonly invocationToolUseId?: string;
  // Host-only native execution proof; removed before renderer/audit payloads.
  readonly hostShellExecutionPlan?: import("./host-shell-execution-plan.js").HostShellExecutionPlan;
  readonly verifiedShellCommand?: import("./verified-shell-command.js").VerifiedShellCommand;
  // Host-owned assessment provenance; never inferred from the displayed reason.
  readonly reviewerOutcome?: ReviewerDispatchOutcome;
  readonly reviewerApprovalBasis?: ReviewerApprovalBasis;
  readonly approvalRuleBasis?: ApprovalRuleBasis;
  readonly readjudicationBasis?: PluginReadjudicationBasis;
  // Host-issued safe projection; structural lookalikes are rejected before IPC.
  readonly executionPlan?: HostShellExecutionPlanAuditProjection;
  readonly forceExplicit?: true;
  readonly ownerUnattended?: boolean;
  // Host-only execution budget handle for approval requests arriving through a transport callback.
  readonly toolApprovalWait?: ToolApprovalWait;
  // Host-only: minted by the app-control card approver alone; such a card is also listed on the Tailnet owner page.
  readonly appControlCard?: AppControlCardMark;
  // Host-only memory capability for this request. One-shot approval routes set this false so a renderer cannot turn a per-invocation decision into a user-approval-store record. It is retained only in pending state.
  readonly durableApprovalRecordAllowed?: boolean;
  // Host-only binding for an explicit plain-shell fallback permit. It is retained only in the pending entry and never serialized to the renderer or audit payload.
  readonly hostShellExecutionPermitBinding?: HostShellExecutionPermitBinding;
  readonly gitBashRuleEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly processCwd?: { readonly directory: ShellApprovalDirectory } | { readonly guestRoute: ExecutionPlan };
  // Host-only: the forced card answers the sandbox-unavailable floor alone (`offersFloorSessionAllow`), so later shells and hooks of this conversation may also pass that floor.
  readonly floorSessionAllowed?: true;
  readonly floorSessionPolicyEpoch?: string;
  // Host-only: the host-derived subject (command text, dialect, cwd, route) an "Allow for this conversation" answer would hold, and the
  // policy epoch it was offered at. Memory only, this conversation only.
  readonly shellConversationSubject?: string;
  readonly shellConversationPolicyEpoch?: string;
  // Host-only: the conversation that keeps this card's "for this conversation" answer when a helper of it asks; read as the answer is stored.
  readonly answerSessionId?: () => string | undefined;
  // Host-only: this request types one command into the user's own host terminal. Only the desktop window answers it (no remote, plugin,
  // parked observer or away answer), it is never remembered and offers no rule saves. Set by the
  // executor from the sealed terminal target, never by a renderer.
  readonly hostTerminal?: HostTerminalApprovalBinding;
  // Derive remote origin only from host-owned controller authority, never reason text or renderer input. Keep it off ApprovalRequest and all renderer payloads; absence means no host-observed remote controller.
  readonly remoteControllerOrigin?: RemoteControllerOrigin;
  // Host-only live controller authority. It stays session-bound and never reaches renderer or audit payloads.
  readonly remoteControllerAuthority?: RemoteControllerAuthority;
  // Observe turn abort while parked so Stop releases the execution lease immediately instead of waiting for approval timeout. Keep the live signal out of renderer, pending-entry and audit payloads; absent means no turn cancellation.
  readonly abortSignal?: AbortSignal;
  /** Host-only observation of a parked card's settlement, before the waiter resumes. */
  readonly onSettled?: (decision: ApprovalDecision) => void;
  // Host-tracked child provenance forces one-shot human approval and stays off renderer requests.
  readonly childProvenance?: ChildAgentProvenance;
};

// The sub-agent run behind an approval ask. Every field is host-owned: the ids come from the run registry and the summary from the parent's own spawn input.
interface ChildAgentProvenance {
  // Session id of the child run whose turn raised the ask.
  childSessionId: string;
  // Display title of the child run, as the dock already labels it.
  childTitle: string;
  // Session the child was spawned from — the parent that would adjudicate.
  originSessionId: string;
  // Host truncation of the parent-authored spawn task.
  spawnTaskSummary: string;
  // Whether the run executes in the background — the host's own fact about how it was started, never the child model's. Absent means foreground, which is the answer that keeps the pre-existing modal route: a run whose posture the host cannot establish is treated as one somebody is watching.
  background?: boolean;
}

const APPROVAL_CHOICES = ["allow-once", "allow-session", "allow-always", "deny-once", "deny-always"] as const;
export type ApprovalChoice = typeof APPROVAL_CHOICES[number];

function approvalLogChoice(value: unknown): ApprovalChoice | undefined {
  return APPROVAL_CHOICES.find(choice => choice === value);
}

export interface ApprovalDecision {
  browserSiteChoice?: BrowserSiteChoice;
  /** The files switch on a schedule's card. Only with an allow for a request that offered it. */
  scheduleFilesOn?: boolean;
  requestId: string;
  choice: ApprovalChoice;
  /** Host refusal before delivery. Renderer responses cannot set host rejection provenance. */
  reasonCode?: "unattended-approval-denied" | "approval-recipient-unresponsive";
  userOwnedSurfaceChoice?: UserOwnedSurfaceChoice;
  // For an `egress-host` ask answered `allow-once`: how long the allow lasts, one of the request's `egressHost.scopes`. Required there, ignored everywhere else; a missing or unoffered scope makes the answer a deny.
  egressScope?: EgressGrantScope;
  // For an `extension-start` ask: the person's own yes or no for each start on the card, by row id. The host accepts it only when it covers exactly the rows the card offered; an allow with no map is honoured only on a one-start card.
  extensionStartChoices?: Readonly<Record<string, ExtensionStartChoice>>;
  // For an `extension-start` ask, from a surface that shows one start at a time: the one row this answer is for. `choice` is that start's yes (allow-once) or no (deny-once). The first answer a row gets stands; the card settles when every row has one.
  extensionStartRow?: string;

  rememberPattern?: string;
  // One-shot structured content captured by renderer-only approval surfaces. Currently used for MCP `elicitation/create` form-mode requests; never persisted in the user-approval memory store.
  elicitationContent?: Record<string, unknown>;
  // Nonce originally issued with the ApprovalRequest. The renderer echoes it back verbatim. Missing or mismatched values cause the decision to be rejected and treated as deny-once.
  nonce?: string;
  // HMAC originally issued with the ApprovalRequest. Echoed back by the renderer. The main process re-computes the expected HMAC from the pending entry and compares using timingSafeEqual.
  hmac?: string;
}

const destinationRuleDisplays = new WeakMap<ApprovalRequestInput, { gate: ApprovalGate; requestId: string }>();

/** The browser route binds its destination-rule explanation to the gate and exact live request. */
export function bindDestinationRuleAskDisplay(request: ApprovalRequestInput, gate: ApprovalGate): void {
  destinationRuleDisplays.set(request, { gate, requestId: request.id });
}

export { APPROVAL_REQUEST_CHANNEL as IPC_APPROVAL_REQUEST } from "../contract/app-contract.js";
// main→renderer: one parked request is no longer answerable. A renderer takes its card down when the turn that asked ends, and that covers the case where the surface holding the turn is still on screen. It is not the only way a request ends: the host retires a parked ask when the tile that asked closes, when a navigation lets go of the tile, on timeout, on abort, on shutdown. In those the surface that would have dropped the card has already unmounted, and without this announcement the card outlives its request — answerable on screen, answering nothing.
export const IPC_APPROVAL_SETTLED = APPROVAL_SETTLED_CHANNEL;

// Host-only timeout provenance; renderer objects can never enter this set.
const hostTimeoutDecisions = new WeakSet<ApprovalDecision>();

export function isHostApprovalTimeoutDecision(
  decision: ApprovalDecision | null | undefined,
): decision is ApprovalDecision {
  return (
    decision !== null &&
    decision !== undefined &&
    hostTimeoutDecisions.has(decision)
  );
}

// Host-generated fail-closed denials are not user-authored deny choices.
const hostRejectedApprovalDecisions = new WeakSet<ApprovalDecision>();
const cancelledApprovalDecisions = new WeakSet<ApprovalDecision>();

export function isHostApprovalCancelledDecision(decision: ApprovalDecision): boolean {
  return cancelledApprovalDecisions.has(decision);
}

export function isHostApprovalRejectedDecision(
  decision: ApprovalDecision | null | undefined,
): decision is ApprovalDecision {
  return (
    decision !== null &&
    decision !== undefined &&
    hostRejectedApprovalDecisions.has(decision)
  );
}

const remoteControllerRevokedDecisions = new WeakSet<ApprovalDecision>();
const REMOTE_CONTROLLER_REFUSAL = "Remote controller authentication or session binding is unavailable.";

export function isHostApprovalControllerRevoked(decision: ApprovalDecision): boolean {
  return remoteControllerRevokedDecisions.has(decision);
}

/** The gate's record of an accepted answer: which way it went, who gave it and the origin that answerer writes. */
export interface AnsweredRecord {
  readonly decision: "allow" | "deny";
  /** The request and action the answer settled; a writer refuses the record for any other. */
  readonly requestId: string;
  readonly toolName: string;
  readonly toolUseId: string | undefined;
  readonly choice: ApprovalChoice;
  readonly answerer: ApprovalAnswerer;
  readonly trustOrigin: TrustOriginWithUnknown;
}

declare const answeredProvenanceBrand: unique symbol;
/** An opaque handle the gate minted for one accepted answer. It carries no answer of its own: the record lives in the gate, keyed by
 * this exact object, so a copy, a spread or an edit of the handle or of the decision cannot change what was answered. */
export type AnsweredProvenance = { readonly kind: "answered"; readonly [answeredProvenanceBrand]: true };
/** Who made a decision: an answerer, the policy for the invocation's own origin, or the host itself. */
export type DecisionProvenance = AnsweredProvenance | RuleProvenance | HostProvenance;
export { HOST_PROVENANCE, RULE_PROVENANCE, type HostProvenance, type RuleProvenance };

// Written once, when the gate accepts an answer. Any decision without a handle is the host's own (timeout, rejection, disposal,
// an aborted turn, a policy recheck, or an object built outside the gate).
const answeredDecisionHandles = new WeakMap<ApprovalDecision, AnsweredProvenance>();
const answeredRecords = new WeakMap<AnsweredProvenance, AnsweredRecord>();

function mintAnsweredProvenance(decision: ApprovalDecision, answerer: ApprovalAnswerer, toolName: string, toolUseId: string | undefined): void {
  const handle = Object.freeze({ kind: "answered" }) as AnsweredProvenance;
  answeredRecords.set(handle, Object.freeze({ decision: decision.choice.startsWith("allow") ? "allow" : "deny",
    requestId: decision.requestId, toolName, toolUseId, choice: decision.choice,
    answerer, trustOrigin: APPROVAL_ANSWERER_TRUST_ORIGINS[answerer] }));
  answeredDecisionHandles.set(decision, handle);
}

/** The record behind a handle the gate minted. A handle the gate never minted is a forged or copied answer, and throws. */
export function answeredProvenanceRecord(provenance: AnsweredProvenance): AnsweredRecord {
  const record = answeredRecords.get(provenance);
  if (record === undefined) throw new Error("approval: an answered provenance the gate did not mint");
  return record;
}

/** A deny without a record is the host's own refusal; an allow without one breaks the gate's contract, and throws. */
export function approvalDecisionTrustOrigin(decision: ApprovalDecision): TrustOriginWithUnknown {
  const handle = answeredDecisionHandles.get(decision);
  if (handle !== undefined) return answeredProvenanceRecord(handle).trustOrigin;
  if (decision.choice.startsWith("allow")) throw new Error("approval: an allow carries no record of who answered");
  return "unknown";
}

/** An answered provenance as a writer may record it: minted by the gate for this action, this decision and this call;
 * an answer bound to no call settles no invocation-scoped row. */
export function answeredRecordForAction(
  provenance: AnsweredProvenance, decision: "allow" | "deny", toolName: string, toolUseId: string | undefined,
): AnsweredRecord {
  const record = answeredProvenanceRecord(provenance);
  if (record.decision !== decision || record.toolName !== toolName || record.toolUseId !== toolUseId) {
    throw new Error(`approval: the answer to ${record.requestId} does not settle this ${decision} of ${toolName}`);
  }
  return record;
}

/** A decision returned for a card it does not answer. The host refuses the call; nobody's answer is recorded. */
export class ApprovalReceiptError extends Error {
  override readonly name = "ApprovalReceiptError";
}

/** The card a returned decision has to answer: its exact request, the action it names and the call it is bound to. */
export interface ExpectedApprovalAnswer {
  readonly requestId: string;
  readonly toolName: string;
  readonly toolUseId: string | undefined;
  readonly extensionStartRow?: string;
}

/** Admit the decision a card's ask returned, before anything judges, saves or acts on it. An answer the gate recorded must be
 * the answer to this request, for this action and this call, in the direction the decision states. A deny without a record is
 * the host's own refusal and passes without a receipt; an allow without one breaks the gate's contract. */
export function admitApprovalAnswer(decision: ApprovalDecision, expected: ExpectedApprovalAnswer): AnsweredRecord | undefined {
  if (decision.requestId !== expected.requestId || decision.extensionStartRow !== expected.extensionStartRow) {
    throw new ApprovalReceiptError("Approval answer does not match the pending request");
  }
  const handle = answeredDecisionHandles.get(decision);
  if (handle === undefined) {
    if (decision.choice.startsWith("allow")) throw new ApprovalReceiptError("approval: an answered decision carries no record of who answered");
    return;
  }
  const record = answeredProvenanceRecord(handle);
  if (record.toolName !== expected.toolName || record.toolUseId !== expected.toolUseId) {
    throw new ApprovalReceiptError(`approval: the answer to ${record.requestId} does not settle this ${record.decision} of ${expected.toolName}`);
  }
  if (record.requestId !== expected.requestId || record.choice !== decision.choice) {
    throw new ApprovalReceiptError("Approval answer does not match the pending request");
  }
  return record;
}

/** The gate's handle for a decision a caller is treating as answered. A missing handle breaks the gate's contract. */
export function answeredApprovalProvenance(decision: ApprovalDecision): AnsweredProvenance {
  const handle = answeredDecisionHandles.get(decision);
  if (handle === undefined) throw new Error("approval: an answered decision carries no record of who answered");
  return handle;
}

/** The trust origin a row records for `decision` made with this provenance; `invocation` is the invocation's own. An answer
 * covers only the decision it gave: a step that turned it into the other decision decided that one by policy. */
export function provenanceTrustOrigin<Origin extends string>(
  provenance: DecisionProvenance, decision: string, invocation: Origin,
): Origin | TrustOriginWithUnknown {
  switch (provenance.kind) {
    case "answered": {
      const record = answeredProvenanceRecord(provenance);
      return record.decision === decision ? record.trustOrigin : invocation;
    }
    case "rule": return invocation;
    case "host": return "unknown";
    default: return provenance satisfies never;
  }
}

export type ApprovalFailureKind = "denied" | "rejected" | "expired" | "unavailable" | "cancelled";

/** Classify a card result after admitting it against its request. */
export function approvalFailureKind(decision: ApprovalDecision): ApprovalFailureKind | undefined {
  if (isAnsweredApprovalDenial(decision)) return "denied";
  if (decision.choice.startsWith("allow")) return undefined;
  if (isHostApprovalCancelledDecision(decision)) return "cancelled";
  if (decision.rememberPattern === NO_APPROVER_MESSAGE) return "unavailable";
  if (isHostApprovalTimeoutDecision(decision)) return "expired";
  return "rejected";
}

/** A refused approval stays host-owned unless the gate recorded a person's denial. */
export function hostApprovalDenialReason(decision: ApprovalDecision): string | undefined {
  switch (approvalFailureKind(decision)) {
    case "cancelled": return "approval request cancelled";
    case "unavailable": return NO_APPROVER_MESSAGE;
    case "expired": return "approval request expired";
    case "rejected": return "approval rejected by host";
    default: return undefined;
  }
}

/** A deny a person answered, as the gate recorded it when it accepted the answer. */
export function isAnsweredApprovalDenial(decision: ApprovalDecision): boolean {
  const handle = answeredDecisionHandles.get(decision);
  if (handle === undefined) return false;
  const record = answeredProvenanceRecord(handle);
  return record.decision === "deny" && record.trustOrigin !== "unknown";
}

// An `egress-host` request is fully specified or it is a bug: it carries its payload with at least one offered scope, offers exactly allow-once and deny-once, and is never recorded in the user-approval store. Any other kind carrying the payload is a bug too.
function assertEgressHostRequestShape(req: ApprovalRequestInput): void {
  if (req.kind !== "egress-host") {
    if (req.egressHost !== undefined) throw new Error("approval: egressHost is only valid on an egress-host request");
    return;
  }
  const payload = req.egressHost;
  if (payload === undefined || payload.scopes.length === 0 || !payload.scopes.every(isEgressGrantScope)) {
    throw new Error("approval: an egress-host request needs egressHost with at least one valid scope");
  }
  if (payload.network !== "public" && payload.network !== "local" && payload.network !== "unverified") {
    throw new Error("approval: an egress-host request names its network (public, local or unverified)");
  }
  if (payload.network !== "public" && payload.scopes.some((scope) => scope === "project" || scope === "always")) {
    throw new Error("approval: a local, private or unverified destination is never offered a persistent scope");
  }
  const choices = req.allowedChoices ?? [];
  if (choices.length !== 2 || !choices.includes("allow-once") || !choices.includes("deny-once")) {
    throw new Error("approval: an egress-host request offers exactly allow-once and deny-once");
  }
  if (req.durableApprovalRecordAllowed !== false) {
    throw new Error("approval: an egress-host request is never recorded in the user-approval store");
  }
}

// An `extension-start` request lists its starts in the signed `args`, offers exactly allow-once and deny-once, always needs a person, belongs to a conversation and is never recorded.
function assertExtensionStartRequestShape(req: ApprovalRequestInput): void {
  if (req.kind !== "extension-start") return;
  if (extensionStartApprovalRows(req.args) === undefined) {
    throw new Error("approval: an extension-start request lists at least one start, each with its own row id");
  }
  const choices = req.allowedChoices ?? [];
  if (choices.length !== 2 || !choices.includes("allow-once") || !choices.includes("deny-once")) {
    throw new Error("approval: an extension-start request offers exactly allow-once and deny-once");
  }
  if (req.durableApprovalRecordAllowed !== false || req.forceExplicit !== true || !req.sessionId) {
    throw new Error("approval: an extension-start request is asked of a person in its conversation and never recorded");
  }
}

// What an answer to an `extension-start` card may be. A map must answer exactly the offered rows and agree with the choice.
// With no map, a deny refuses every start and an allow is an answer only on a one-start card. "desktop-only": a surface other
// than the desktop said one allow to several starts; that is no start's answer, so the card stays open. Such a surface answers
// one start at a time instead (`extensionStartRow`).
function extensionStartAnswerProblem(
  offered: readonly string[], decision: ApprovalDecision, nativeRenderer: boolean, rowsAlreadyAnswered: number,
  trustedWindowsIds: ReadonlySet<string> | undefined,
): string | "desktop-only" | undefined {
  const choices: unknown = decision.extensionStartChoices;
  if (choices === undefined) {
    // A lone allow speaks for a start only when that start is the whole card and nobody has answered it.
    if (decision.choice === "deny-once" || (offered.length === 1 && rowsAlreadyAnswered === 0)) return undefined;
    return nativeRenderer ? "extension start answers missing" : "desktop-only";
  }
  if (!isExtensionStartChoices(choices)) return "extension start answers malformed";
  const answered = Object.keys(choices);
  if (answered.length !== offered.length || !offered.every((id) => Object.hasOwn(choices, id))) return "extension start answers do not match the starts offered";
  if (answered.some(id => choices[id] === "trust-definition" && !trustedWindowsIds?.has(id))) return "extension start trust not offered";
  if ((decision.choice === "allow-once") !== Object.values(choices).some(choice => choice !== "no")) return "extension start answers disagree with the choice";
  return undefined;
}

function markHostApprovalRejectedDecision(
  decision: ApprovalDecision,
): ApprovalDecision {
  hostRejectedApprovalDecisions.add(decision);
  return decision;
}

function hostControllerRevokedDecision(requestId: string): ApprovalDecision {
  const decision = markHostApprovalRejectedDecision({ requestId, choice: "deny-once", rememberPattern: REMOTE_CONTROLLER_REFUSAL });
  remoteControllerRevokedDecisions.add(decision);
  return decision;
}

function unresponsiveRecipientDecision(requestId: string): ApprovalDecision {
  return markHostApprovalRejectedDecision({
    requestId, choice: "deny-once", reasonCode: "approval-recipient-unresponsive",
    rememberPattern: t("reasonCodes.approval-recipient-unresponsive"),
  });
}

type ApprovalCancellationReason = "caller-abort" | "session-close" | "project-scope-changed";

function hostCancellationDecision(requestId: string, reason?: ApprovalCancellationReason): ApprovalDecision {
  const decision = markHostApprovalRejectedDecision({
    requestId, choice: "deny-once",
    ...(reason === undefined ? {} : { rememberPattern: `approval cancelled: ${reason}` }),
  });
  cancelledApprovalDecisions.add(decision);
  return decision;
}

// Renderer-visible approval decisions are ordinary objects. This private map records the exact object that completed an HMAC-verified, explicit, one-shot Plan-B approval, so a structural `{ choice: "allow-once" }` cannot mint a plain-shell capability.
const hostApprovedOneShotExecutionBindings = new WeakMap<
  ApprovalDecision,
  HostShellExecutionPermitBinding
>();

function sameHostShellExecutionPermitBinding(
  actual: HostShellExecutionPermitBinding,
  expected: HostShellExecutionPermitBinding,
): boolean {
  return (
    actual.planIdentity === expected.planIdentity &&
    actual.plan === expected.plan &&
    actual.toolName === expected.toolName &&
    actual.toolUseId === expected.toolUseId &&
    actual.command === expected.command &&
    actual.requestedCwd === expected.requestedCwd &&
    actual.executionCwd === expected.executionCwd &&
    actual.resolvedCwd === expected.resolvedCwd &&
    actual.cwdIdentity === expected.cwdIdentity &&
    actual.timeoutSeconds === expected.timeoutSeconds &&
    actual.executionMode === expected.executionMode &&
    actual.justification === expected.justification &&
    actual.runInBackground === expected.runInBackground &&
    actual.allowedDirectories.length === expected.allowedDirectories.length &&
    actual.allowedDirectories.every(
      (directory, index) => directory === expected.allowedDirectories[index],
    )
  );
}

// The Plan-B binding is deliberately renderer-invisible, but it must describe exactly the shell action the renderer is asked to approve. Otherwise an in-process caller could present a benign request while retaining a binding for a different plain-host spawn. Normalize only the schema-relevant shell fields so an omitted default timeout has the same meaning on both sides.
/**
 * A command card whose plan does not prove isolation. A rule that lets it run so is made at this computer only (owner decision
 * 2026-12-24). An extension tool that declares itself a shell has no command rule; its allows are ordinary ones.
 */
function runsWithoutIsolation({ toolCategory, executionPlan, shellRule }: Pick<ApprovalRequest, "toolCategory" | "executionPlan" | "shellRule">): boolean {
  return toolCategory === "shell" && shellRule !== undefined && executionPlan?.sandboxed !== true;
}

function matchesHostShellExecutionPermitBindingRequest(
  request: Omit<ApprovalRequest, "requireExplicit">,
  binding: HostShellExecutionPermitBinding,
): boolean {
  if (
    request.category !== "tool" ||
    (request.kind !== undefined && request.kind !== "tool" && request.kind !== "out-of-allowed-dir") ||
    request.source !== "builtin" ||
    request.toolCategory !== "shell" ||
    request.toolName !== binding.toolName ||
    typeof binding.resolvedCwd !== "string" || binding.resolvedCwd.trim().length === 0
  ) {
    return false;
  }
  try {
    const parsed = parseHostShellExecutionInput(request.args);
    if (parsed === undefined || parsed.executionMode !== binding.plan.executionRequest) return false;
    return canonicalStringify({
      command: parsed.command,
      cwd: parsed.cwd ?? null,
      timeoutSeconds: parsed.timeoutSeconds,
      executionMode: parsed.executionMode,
      justification: parsed.justification ?? null,
      runInBackground: parsed.runInBackground,
    }) === canonicalStringify({
      command: binding.command,
      cwd: binding.requestedCwd ?? null,
      timeoutSeconds: binding.timeoutSeconds,
      executionMode: binding.executionMode,
      justification: binding.justification ?? null,
      runInBackground: binding.runInBackground,
    });
  } catch {
    // A malformed/proxy argument or binding is never approval-equivalent.
    return false;
  }
}

// Verify and burn the host-only receipt for a Plan-B execution permit. A mismatch is terminal for that receipt to prevent action probing or replay.
export function consumeHostApprovedOneShotExecutionBinding(
  decision: ApprovalDecision | undefined,
  expected: HostShellExecutionPermitBinding,
): boolean {
  if (decision === undefined) return false;
  const actual = hostApprovedOneShotExecutionBindings.get(decision);
  if (actual === undefined) return false;
  hostApprovedOneShotExecutionBindings.delete(decision);
  return sameHostShellExecutionPermitBinding(actual, expected);
}

interface ApprovalPolicyTransition {
  readonly from: string;
  to: string;
  valid: boolean;
  saving: boolean;
}

export interface ApprovalPolicyMutation {
  readonly permission?: { readonly from: string; readonly to: string };
  readonly approvals?: { readonly from: string; readonly to: string; readonly scope: string };
  readonly directories?: { readonly from: readonly string[]; readonly to: readonly string[]; readonly directory: string; readonly scope: "session" | "always" };
}

/** What a held allow save reports once it ran: the store it moved, and that store's generation before and after. */
type StagedAllowSaveResult =
  | { readonly ok: true; readonly store: "rules"; readonly from: string; readonly to: string; readonly scope: "session" | "run" | "project" | "always" }
  | { readonly ok: true; readonly store: "exact"; readonly from: string; readonly to: string; readonly scope: string }
  | { readonly ok: false; readonly error: string };
export type StagedAllowSave = (controller: ApprovalPersistenceGuard) => Promise<StagedAllowSaveResult>;

const POLICY_CHANGED_WHILE_PENDING = "Permission policy changed while approval was pending";

// Rule saves increment the manager generation once and, for project rules,
// the project revision once. Concurrent policy changes cannot join this receipt.
function isRuleSaveStep(before: string, after: string, scope: "session" | "run" | "project" | "always" | undefined): boolean {
  const beforeParts = before.split(":");
  const afterParts = after.split(":");
  const generation = Number(beforeParts[0]);
  const revision = Number(beforeParts[1]);
  return scope !== undefined && beforeParts.length === 3 && afterParts.length === 3 &&
    Number.isSafeInteger(generation) && Number.isSafeInteger(revision) && generation >= 0 && revision >= 0 &&
    afterParts[0] === String(generation + 1) &&
    afterParts[1] === String(revision + (scope === "project" ? 1 : 0)) &&
    afterParts[2] === beforeParts[2];
}

function isExactSaveStep(before: string, after: string, scope: string): boolean {
  const generation = Number(before);
  return Number.isSafeInteger(generation) && generation >= 0 && after === String(generation + 1) &&
    ["session", "run", "persistent", "global"].includes(scope);
}

/** The card the Tailnet owner page shows for a phone-offerable entry. */
function requestedOutputContent(entry: PendingEntry): RequestedOutputCardContent | AppControlCardContent | undefined {
  return entry.requestedOutput?.appControl ? entry.requestedOutput.content : entry.rendererRequest?.requestedOutputCard;
}

interface PendingEntry {
  /** The card as a page shows it that may answer for the conversation, built once from the masked renderer request. */
  pageCard?: PageApprovalCard & { resolvedBy?: RequestedOutputCardResolution; listed?: boolean };
  /** A card the Tailnet owner page may also answer: a requested output, or a host app-control card (`appControl`). */
  requestedOutput?: {
    invocation: RequestedOutputSlotInvocation;
    deadline: number;
    resolvedBy?: RequestedOutputCardResolution;
    appControl?: true;
    /** The app-control card as the page shows it, built once from the masked renderer request. */
    content?: AppControlCardContent;
  };
  /** The pending-answer owner judges this card: an allow its person asks to remember is held until that answer stands. */
  defersAllowSaves?: true;
  explicitAskRule?: true;
  stagedAllowSave?: StagedAllowSave;
  turnSignal?: AbortSignal;
  presentationSignal: AbortSignal;
  /** The conversation that waits for an unattributed card; it owns nothing of it. */
  askedDuring?: string;
  /** Unattributed cards, and those kept at this computer, stay with their recipient until that window leaves. */
  unattributedOwner?: SurfaceRef;
  /** The window that was sent the card; the settle announcement reaches it and whichever renderer shows the session by then. */
  readonly sent: { to: SurfaceRef | null };
  projectDelivery?: { project: WorkBoardApprovalProject; recipient: SurfaceRef | null };
  exactSaveTransition?: ApprovalPolicyTransition & { scope: string };
  browserSite?: string;
  scheduleFiles?: true;
  userOwnedSurface?: UserOwnedSurface;
  userOwnedSurfaceReviewFallback?: true;
  ruleSaveTransition?: ApprovalPolicyTransition;
  resolve: (decision: ApprovalDecision, refusedRecipient?: SurfaceRef) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  // Permission origin captured with the approval prompt.
  trustOrigin: string;
  // Conversation attribution captured with the prompt, so the decided / timeout / cancelled audit rows name the same conversation the requested row did even though the request object is long gone by then.
  sessionId?: string;
  // Remote-controller origin captured with the prompt. Host-only, exactly as it is on ApprovalRequestInput — it is retained here and never sent anywhere, so the rows written long after the request object is gone (decided, timeout, cancelled) can still state where the blocked turn came from.
  remoteControllerOrigin?: RemoteControllerOrigin;
  remoteControllerAuthority?: RemoteControllerAuthority;
  toolName: string;
  // Raw host-owned finalized input; never forwarded from this pending entry.
  args: unknown;
  category: "tool" | "agent-action";
  kind?: ApprovalKind;
  allowedChoices?: readonly ApprovalChoice[];
  toolCategory?: ToolCategory;
  // Host-derived verdict shown by the renderer and enforced for recording.
  verdictAtApproval: RiskVerdict["level"];
  readjudication?: PluginReadjudicationEvidence;
  source?: ToolSource;
  sourcePluginId?: string;
  approvalScope?: string;
  // Host-resolved directory scope carried from the request. `/allow` reads it from HERE, not from the renderer's copy: the renderer sends only a request id and a sentence, so the paths an approval sentence can ever resolve to are the ones this process derived when it raised the prompt.
  outOfAllowedDir?: {
    candidatePath: string;
    suggestedParent: string | null;
  };
  // The row ids an `extension-start` ask offered, kept host-side for the answer check.
  extensionStartIds?: readonly string[];
  trustedWindowsStartIds?: ReadonlySet<string>;
  // Rows a one-start-at-a-time surface has already answered. The first answer a row gets stands.
  extensionStartRowAnswers?: Map<string, ExtensionStartChoice>;
  // The scopes an `egress-host` ask offered, kept host-side for the answer check.
  egressScopes?: readonly EgressGrantScope[];
  // An `egress-host` ask's destination and host rule context, kept host-side for a card's rule save (`getRequestSnapshot`).
  egressRule?: {
    host: string;
    port: number;
    network: EgressGrantNetwork;
    rule: string | null;
    projectCwd?: string;
  };
  // approval cache key captured server-side at request emit time. The userApprovalRecord IPC handler reads this via ApprovalGate.getRequestSnapshot instead of trusting the renderer to echo it back. Optional because non-tool kinds (out-of-allowed-dir, agent-action) do not propagate a cache key.
  approvalCacheKey?: string;
  // Captured with approvalCacheKey; see ApprovalRequest.
  approvalMemory?: ApprovalMemory;
  // Host-owned permission to create a user-approval-store record.
  durableApprovalRecordAllowed: boolean;
  persistentAllowAllowed: boolean;
  // The stage a template run's session asked for and whether the host offered "Allow for this run" on the card; the record handlers
  // require the offer.
  runStage: ApprovalRequest["runStage"];
  shellRule?: ShellRuleApproval;
  shellRuleProjectRoot?: ProjectRuleRootBinding;
  gitBashExecutable?: GitBashExecutableProof;
  // Host-only: the floor a "This session" save on this card answers (never sent to the renderer).
  floorSessionGrant?: FloorSessionGrant & { policyEpoch: string; plan: NonNullable<ApprovalRequestInput["hostShellExecutionPlan"]> };
  shellConversationGrant?: { readonly subject: string; readonly policyEpoch: string };
  answerSessionId?: ApprovalRequestInput["answerSessionId"];
  hostShellExecutionPlan?: import("./host-shell-execution-plan.js").HostShellExecutionPlan;
  verifiedShellCommand?: import("./verified-shell-command.js").VerifiedShellCommand;
  invocationToolUseId?: string;
  projectCwd?: string;
  workingDirectoryIdentity?: string;
  shellWorkingDirectory?: { readonly path: string; readonly identity: ShellWorkingDirectoryIdentity };
  riskCeilingAtApproval?: RiskLevel;
  executionPlan?: HostShellExecutionPlanAuditProjection;
  hostShellExecutionPermitBinding?: HostShellExecutionPermitBinding;
  hostTerminal?: HostTerminalApprovalBinding;
  // Confused-deputy nonce issued for this request (echoed back verbatim)
  nonce: string;
  // Expected HMAC for this request (confused-deputy defense)
  expectedHmac: string;
  // The request exactly as the renderer received it — masked, sealed, signed — so a renderer that (re)loads while this entry is parked can be handed the same card again. Written right before the send: an entry a host observer settled during the park announcement never gets one, and needs none, because nothing is waiting on it any more.
  rendererRequest?: ApprovalRequest;
}

// Main-process observers answer through the same integrity/choice-checked resolve path using only coarse identity and echo credentials. Never expose args, paths, reason, verdict, nonce or HMAC over IPC/provider wires; those credentials are resolution capability.
export interface PendingApprovalView {
  readonly requestId: string;
  readonly toolName: string;
  readonly toolUseId?: string;
  readonly source?: ToolSource;
  readonly category: "tool" | "agent-action";
  readonly kind?: ApprovalKind;
  readonly allowedChoices?: readonly ApprovalChoice[];
  // Conversation attribution, as on the request; never renderer-supplied.
  readonly sessionId?: string;
  // An `extension-start` ask's row ids, in card order, so a surface that shows one start at a time can answer each (`ApprovalDecision.extensionStartRow`). Opaque: no start name or key.
  readonly extensionStartRows?: readonly string[];
  // Echo material ApprovalGate.resolve verifies; host-internal only.
  readonly nonce: string;
  readonly hmac: string;
}

// Host-internal observer of the gate's pending set. `onPending` fires when a request is parked for an interactive answer — after transport and card-integrity checks, so an observer can never offer a decision the desk was never offered. `onSettled` fires exactly when the parked request stops being answerable, whatever settled it: a desk answer, a remote answer, the timeout, a turn abort, a cancel, or shutdown. Observers must tolerate `onSettled` for ids they never saw and must never throw; a throwing observer is swallowed so it cannot alter approval flow.
export interface PendingApprovalObserver {
  canReceiveToolApproval?(sessionId: string, authority: RemoteControllerAuthority): boolean;
  onPending(view: PendingApprovalView): void;
  onSettled(requestId: string, decision: ApprovalDecision): void;
}

// Audit vocabulary for who answered an approval, and the closed set of answerers itself: ApprovalAnswerer is `keyof` this table, so the type cannot gain a member without that member also declaring the token it writes to the audit row. This table is the single authority; there is no path that widens one without the other. The dimension exists because an audit that cannot name the answerer cannot support a review of what happened while nobody was watching. It was recorded while `desk` was still the only answerer, which is what made adding the second one a one-line change here rather than a retrofit across every row.
const APPROVAL_ANSWERER_AUDIT_TOKENS = {
  // The app window: a renderer response to the approval dock.
  desk: "desk",
  // The same dock on the screen of a paired computer of the owner, in a conversation it opened.
  "paired-computer": "paired-computer",
  // Only a verified paired owner button press may identify this host-only answerer.
  "platform-bridge": "platform-bridge",
  "tailnet-surface": "tailnet-surface",
  // The headless one-shot runner (`--exec`): no window, no owner, no dock. It answers every parked request with a deny so an unattended process cannot sit on the gate's timeout. Distinct from every token above for the reason the dimension exists — a reviewer must be able to tell "the owner declined this call" from "nobody was there and the host declined it on their behalf", and only this token can carry the second.
  "headless-exec": "headless-exec",
} as const;

// The trust origin of each answerer's decision, exhaustive over ApprovalAnswerer: a new answerer does not compile until it names one.
// The headless runner's deny is the host's, not a person's.
const APPROVAL_ANSWERER_TRUST_ORIGINS = {
  desk: "user-keyboard",
  "paired-computer": "tailnet-surface",
  "platform-bridge": "platform-bridge",
  "tailnet-surface": "tailnet-surface",
  "headless-exec": "unknown",
} as const satisfies Record<ApprovalAnswerer, TrustOriginWithUnknown>;

// Who answered an approval. Host-derived at answer time from the code path that received the answer. It is never read out of the ApprovalDecision payload, out of the request, out of a provider's output, or inferred from the localizable free-text `reason` — a value any of those can influence is not attribution.
export type ApprovalAnswerer = keyof typeof APPROVAL_ANSWERER_AUDIT_TOKENS;

// Audit token for a value that is not a known ApprovalAnswerer.
const UNRECOGNIZED_APPROVAL_ANSWERER = "unrecognized-answerer";

// Unknown answerers render as an anomaly, never desk or raw text that could forge audit fields. Check own properties so inherited names cannot qualify.
export function approvalAnswererAuditToken(
  answeredBy: ApprovalAnswerer,
): string {
  return Object.hasOwn(APPROVAL_ANSWERER_AUDIT_TOKENS, answeredBy)
    ? APPROVAL_ANSWERER_AUDIT_TOKENS[answeredBy]
    : UNRECOGNIZED_APPROVAL_ANSWERER;
}

// Audit vocabulary for the remote controller behind an approval. A TOTAL `Record` over the authority kinds. `RemoteControllerOrigin` is owned by `shared/chat-origin.ts`, which is where the set of controllers is decided; making the table total means a new controller kind added there fails to compile here until it declares the token it writes. The set keeps its one owner and this table cannot silently fall behind it.
const REMOTE_CONTROLLER_ORIGIN_AUDIT_TOKENS: Record<
  RemoteControllerOrigin,
  string
> = {
  "tailnet-controller": "tailnet-controller",
  "platform-bridge": "platform-bridge",
  "own-computer": "own-computer",
};

// Audit token for an approval no remote controller stands behind.
const LOCAL_APPROVAL_ORIGIN = "none";

// Audit token for a value that is not a known RemoteControllerOrigin.
const UNRECOGNIZED_REMOTE_CONTROLLER_ORIGIN = "unrecognized-remote-origin";

// Every approval row states remote origin, including none; unknown values become anomalies without echoing raw text. Check own properties to reject inherited controller names.
export function remoteControllerOriginAuditToken(
  origin: RemoteControllerOrigin | undefined,
): string {
  if (origin === undefined) return LOCAL_APPROVAL_ORIGIN;
  return Object.hasOwn(REMOTE_CONTROLLER_ORIGIN_AUDIT_TOKENS, origin)
    ? REMOTE_CONTROLLER_ORIGIN_AUDIT_TOKENS[origin]
    : UNRECOGNIZED_REMOTE_CONTROLLER_ORIGIN;
}

interface ApprovalAuditFields {
  toolName: string;
  category: "tool" | "agent-action";
  kind?: ApprovalKind;
  toolCategory?: ToolCategory;
  source?: ToolSource;
  sourcePluginId?: string;
  approvalScope?: string;
  trustOrigin?: string;
  // Host-set marker for the remote controller behind the asking turn. Unlike answeredBy it is written on every row, because every approval either came from a remote turn or did not — there is no third state for an absence to encode.
  remoteControllerOrigin?: RemoteControllerOrigin;
  // Set only on a row that records an actual answer. Rows for outcomes the host reached on its own — timeout, sensitive-path hard-block, send failure, cancellation, read-only auto-approve — leave it undefined, because "nobody answered" is a different fact from "the desk answered" and the row marker already names which host outcome it was.
  answeredBy?: ApprovalAnswerer;
}

// Constant-time comparison of the echoed (nonce, hmac) pair against the pending entry's expected values (confused-deputy defense). Returns false if either field is missing or malformed; returns true only when both the nonce and HMAC match byte-for-byte.
function verifyApprovalIntegrity(
  entry: PendingEntry,
  decision: ApprovalDecision,
): boolean {
  const { nonce, hmac } = decision;
  if (typeof nonce !== "string" || typeof hmac !== "string") return false;
  if (nonce.length !== entry.nonce.length) return false;
  if (hmac.length !== entry.expectedHmac.length) return false;
  const nonceA = Buffer.from(nonce);
  const nonceB = Buffer.from(entry.nonce);
  const hmacA = Buffer.from(hmac);
  const hmacB = Buffer.from(entry.expectedHmac);
  if (nonceA.length !== nonceB.length || hmacA.length !== hmacB.length) {
    return false;
  }
  return timingSafeEqual(nonceA, nonceB) && timingSafeEqual(hmacA, hmacB);
}

// ApprovalGate

// Resolve the registered conversation owner or the initial unattributed recipient. Release observation lets a parked unattributed card hand off only when its recipient leaves.
export type ApprovalSurfaceResolver = ((
  sessionId: string | undefined,
) => SurfaceRef | null) & {
  observeOwnerReleased?: (listener: (owner: SurfaceRef) => void) => () => void;
  projectOf?: (sessionId: string | undefined) => WorkBoardApprovalProject | undefined;
  findProjectRecipient?: (root: string | undefined) => SurfaceRef | null;
  projectAllows?: (recipient: SurfaceRef, root: string | undefined) => boolean;
};

/** Thrown when a Tailnet-controller approval reaches a synchronous answer path; such answers must use the fresh-identity methods. */
export class ApprovalFreshIdentityRequiredError extends Error {
  readonly code = "approval-fresh-identity-required";
  constructor(readonly requestId: string) {
    super(`Approval ${requestId} belongs to a Tailnet controller and must be answered through a fresh-identity path`);
    this.name = "ApprovalFreshIdentityRequiredError";
  }
}

const MAX_REQUESTED_OUTPUT_PAGES = 256;
const MAX_REQUESTED_OUTPUT_RESOLUTIONS = 256;
const REQUESTED_OUTPUT_OFFER_TTL_MS = 30_000;

type CardPage = RequestedOutputPage & Required<Pick<RequestedOutputPage, "conversation">>;
const isCardPage = (page: RequestedOutputPage): page is CardPage => page.conversation !== undefined;
const conversationOf = (entry: PendingEntry): string | undefined => entry.sessionId ?? entry.askedDuring;
const pageContent = (entry: PendingEntry) => requestedOutputContent(entry) ?? entry.pageCard?.content;

type DesktopAnswerer = { surface: SurfaceRef; frame: "main" };

type OutputAnswerResult = "accepted" | "approval-already-resolved" | "requested-output-card-unavailable";
/** Saves what a card's answer remembers (`createCardAnswerRecorder`). */
type CardAnswerRecorder = (body: Record<string, unknown>, surface: SurfaceRef) => Promise<{ readonly ok: boolean; readonly error?: string }>;

type OutputAnswer = [handle: string, choice: RequestedOutputCardChoice, page: RequestedOutputPage, starts?: Readonly<Record<string, ExtensionStartChoice>>];
type SignedAnswer = [requestId: string, decision: ApprovalDecision, answerer: ApprovalAnswerer | DesktopAnswerer, signal?: AbortSignal];

// Page handles carry their own deadline and authority. Keep their verification separate from signed card answers.
function isOutputAnswer(args: OutputAnswer | SignedAnswer): args is OutputAnswer {
  return typeof args[1] === "string";
}

export interface ApprovalPort {
  requestAndWait(request: ApprovalRequestInput): Promise<ApprovalDecision>;
  resolveWithFreshIdentity(...args: OutputAnswer): Promise<OutputAnswerResult>;
  resolveWithFreshIdentity(...args: SignedAnswer): Promise<ApprovalDecision | null>;
  observePending(observer: PendingApprovalObserver): () => void;
}

export class ApprovalGate implements ApprovalPort {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly requestedOutputInvocations = new Map<string, RequestedOutputApproval>();
  private readonly requestedOutputPages = new Map<string, { page: RequestedOutputPage; expiresAt: number; offers: Map<string, number> }>();
  private readonly requestedOutputResolutions = new Map<string, RequestedOutputResolution>();

  // Pages that show a conversation and may answer its cards: present for as long as their authority holds, however seldom they ask for news.
  private readonly cardPages = new Map<string, CardPage>();
  // The page behind a surface that exists only while one of its answers is taken.
  private readonly pageAnswers = new Map<string, CardPage>();
  private cardAnswerRecorder?: CardAnswerRecorder;

  /** The page saves what its answer remembers through the same function as the window. */
  setCardAnswerRecorder(recorder: CardAnswerRecorder): void {
    this.cardAnswerRecorder = recorder;
  }

  private pageShows(page: CardPage, sessionId: string | undefined): boolean {
    return sessionId !== undefined && page.authority.isCurrent() && approvalConversationRoot(sessionId) === page.conversation.sessionId;
  }

  /** Whether someone sits at a page that shows this conversation and may answer its cards; with `controller`, whether it is that person. */
  private pagePresent(sessionId: string | undefined, controller?: RemoteControllerAuthority): boolean {
    if (this.lifetime.signal.aborted || (controller !== undefined && controller.kind !== "tailnet-controller")) return false;
    for (const [id, page] of this.cardPages) {
      if (!page.authority.isCurrent()) { this.cardPages.delete(id); continue; }
      const at = page.conversation.controller;
      if (this.pageShows(page, sessionId) && (controller === undefined || controller.actorId === at.actorId
        && controller.pairedShare?.pairingId === at.pairedShare?.pairingId && controller.pairedShare?.shareId === at.pairedShare?.shareId)) return true;
    }
    return false;
  }

  /** Whether this page shows the conversation and may answer for it now. */
  pageShowsConversation(page: RequestedOutputPage, sessionId: string): boolean {
    return !this.lifetime.signal.aborted && isCardPage(page) && this.pageShows(page, sessionId);
  }

  bindRequestedOutput(sessionId: string, invocation: RequestedOutputApproval): () => void {
    if (this.requestedOutputInvocations.has(sessionId)) throw new Error("Requested output invocation already bound");
    this.requestedOutputInvocations.set(sessionId, invocation);
    return () => { this.requestedOutputInvocations.delete(sessionId); };
  }

  private currentOutputPage(page: RequestedOutputPage) {
    const registered = this.requestedOutputPages.get(page.id);
    if (!registered) return;
    if (Date.now() >= registered.expiresAt || !registered.page.authority.isCurrent()) {
      this.requestedOutputPages.delete(page.id);
      return;
    }
    return registered.page.login === page.login && page.authority.isCurrent() ? registered : undefined;
  }

  hasRequestedOutputPage(projectRoot?: string): boolean {
    return [...this.requestedOutputPages.values()].some(({ page }) =>
      this.canReceiveRequestedOutputs(page, projectRoot));
  }

  canReceiveRequestedOutputs(page: RequestedOutputPage, projectRoot?: string): boolean {
    return this.currentOutputPage(page) !== undefined && page.canViewProject(projectRoot);
  }

  private requestedOutputHandle(pageId: string, requestId: string, deadline: number, entry: PendingEntry): string {
    const signature = createHmac("sha256", this.sessionKey).update(JSON.stringify([pageId, requestId, deadline, entry.expectedHmac])).digest("hex");
    return `${requestId}.${deadline}.${signature}`;
  }

  private rememberResolution(requestId: string, resolution: Omit<RequestedOutputResolution, "expiresAt">): void {
    this.requestedOutputResolutions.set(requestId, { ...resolution, expiresAt: Date.now() + REQUESTED_OUTPUT_OFFER_TTL_MS });
    for (const oldest of this.requestedOutputResolutions.keys()) {
      if (this.requestedOutputResolutions.size <= MAX_REQUESTED_OUTPUT_RESOLUTIONS) break;
      this.requestedOutputResolutions.delete(oldest);
    }
  }

  private canOfferCard(entry: PendingEntry, page: RequestedOutputPage, now: number): boolean {
    const output = entry.requestedOutput;
    if (!output) return entry.pageCard !== undefined && isCardPage(page) && this.pageShows(page, conversationOf(entry));
    return now < output.deadline && page.canViewProject(output.invocation.projectRoot) && output.invocation.canExecute();
  }

  listRequestedOutputCards(page: RequestedOutputPage): readonly RequestedOutputCardView[] {
    if (!page.authority.isCurrent()) return [];
    const now = Date.now();
    if (isCardPage(page)) {
      this.cardPages.delete(page.id);
      this.cardPages.set(page.id, page);
      for (const oldest of this.cardPages.keys()) {
        if (this.cardPages.size <= MAX_REQUESTED_OUTPUT_PAGES) break;
        this.cardPages.delete(oldest);
      }
    }
    const offers = this.currentOutputPage(page)?.offers ?? new Map<string, number>();
    this.requestedOutputPages.delete(page.id);
    this.requestedOutputPages.set(page.id, { page, expiresAt: now + REQUESTED_OUTPUT_OFFER_TTL_MS, offers });
    for (const oldest of this.requestedOutputPages.keys()) {
      if (this.requestedOutputPages.size <= MAX_REQUESTED_OUTPUT_PAGES) break;
      this.requestedOutputPages.delete(oldest);
    }
    const cards: RequestedOutputCardView[] = [];
    for (const id of offers.keys()) if (!this.pending.has(id)) offers.delete(id);
    for (const [requestId, entry] of this.pending) {
      const content = pageContent(entry);
      if (!content || !this.canOfferCard(entry, page, now)) continue;
      const offered = offers.get(requestId);
      const deadline = offered !== undefined && offered > now ? offered : Math.min(entry.requestedOutput?.deadline ?? Number.POSITIVE_INFINITY, now + REQUESTED_OUTPUT_OFFER_TTL_MS);
      offers.set(requestId, deadline);
      if (!entry.requestedOutput && entry.pageCard) entry.pageCard.listed = true;
      cards.push({ requestId, content, handle: this.requestedOutputHandle(page.id, requestId, deadline, entry) });
    }
    for (const [requestId, resolution] of this.requestedOutputResolutions) {
      if (now >= resolution.expiresAt) this.requestedOutputResolutions.delete(requestId);
      else if (resolution.conversationId === undefined ? page.canViewProject(resolution.projectRoot)
        : isCardPage(page) && this.pageShows(page, resolution.conversationId)) cards.push({ requestId, resolvedBy: resolution.by });
    }
    return cards;
  }

  filterCurrentRequestedOutputCards(page: RequestedOutputPage, cards: readonly RequestedOutputCardView[]): readonly RequestedOutputCardView[] {
    const registered = this.currentOutputPage(page);
    if (!registered) return [];
    const now = Date.now();
    return cards.filter(card => {
      if (!("handle" in card)) return true;
      const entry = this.pending.get(card.requestId);
      const deadline = registered.offers.get(card.requestId);
      return entry !== undefined && pageContent(entry) === card.content
        && deadline !== undefined && now < deadline && this.canOfferCard(entry, page, now)
        && card.handle === this.requestedOutputHandle(page.id, card.requestId, deadline, entry);
    });
  }

  private async answerRequestedOutputCard(handle: string, choice: RequestedOutputCardChoice, page: RequestedOutputPage, starts?: Readonly<Record<string, ExtensionStartChoice>>): Promise<OutputAnswerResult> {
    const [requestId, deadlineText] = handle.split(".");
    const entry = this.pending.get(requestId);
    if (!entry) return "approval-already-resolved";
    const output = entry.requestedOutput;
    const deadline = Number(deadlineText);
    if (!output) return entry.pageCard && isCardPage(page) ? this.answerPageCard(entry, requestId, { handle, deadline }, choice, page, starts) : "requested-output-card-unavailable";
    const current = () => output.invocation.canExecute() && page.canViewProject(output.invocation.projectRoot)
      && Date.now() < deadline && this.currentOutputPage(page)?.offers.get(requestId) === deadline;
    if (!current() || handle !== this.requestedOutputHandle(page.id, requestId, deadline, entry)) return "requested-output-card-unavailable";
    if (!await page.authority.refreshCurrent() || !await refreshRemoteControllerBoundToSession(entry.remoteControllerAuthority, entry.sessionId)) return "requested-output-card-unavailable";
    if (this.pending.get(requestId) !== entry) return "approval-already-resolved";
    if (!current()) return "requested-output-card-unavailable";
    const winner = { isCurrent: page.authority.isCurrent, refreshCurrent: page.authority.refreshCurrent };
    const decision = this.resolveDecision(requestId, { requestId, choice, nonce: entry.nonce, hmac: entry.expectedHmac }, "tailnet-surface", false, undefined, true, winner);
    return decision && !isHostApprovalRejectedDecision(decision) ? "accepted" : "requested-output-card-unavailable";
  }

  /**
   * The page's answer to an approval card of its conversation. It stands for the window here (owner decision 2027-01-02): the same saving, the
   * same checks and the same single settlement, so whichever answer comes first counts and the other finds the card gone.
   */
  private async answerPageCard(entry: PendingEntry, requestId: string, offer: { handle: string; deadline: number }, choice: RequestedOutputCardChoice, page: CardPage, starts?: Readonly<Record<string, ExtensionStartChoice>>): Promise<OutputAnswerResult> {
    const unavailable = "requested-output-card-unavailable";
    const answer = entry.pageCard?.answers[choice];
    const current = () => this.pageShows(page, conversationOf(entry)) && Date.now() < offer.deadline && this.currentOutputPage(page)?.offers.get(requestId) === offer.deadline;
    if (!answer || !current() || offer.handle !== this.requestedOutputHandle(page.id, requestId, offer.deadline, entry)) return unavailable;
    if (!await page.authority.refreshCurrent()) return unavailable;
    const senderCurrent = await refreshRemoteControllerBoundToSession(entry.remoteControllerAuthority, entry.sessionId);
    if (this.pending.get(requestId) !== entry) return "approval-already-resolved";
    if (!current()) return unavailable;
    if (!senderCurrent) { this.refuseRevokedController(requestId, entry); return unavailable; }
    const surface: SurfaceRef = { surfaceId: `page-answer:${randomUUID()}`, generation: 1 };
    updateApprovalSurface({ kind: "surface/attached", surface, state: "running", connection: page.conversation.controller });
    this.pageAnswers.set(surface.surfaceId, page);
    try {
      if (answer.record) {
        const saved = await this.cardAnswerRecorder?.({ ...answer.record, requestId }, surface);
        if (this.pending.get(requestId) !== entry) return "approval-already-resolved";
        if (saved?.ok !== true || !this.pageShows(page, conversationOf(entry))) return unavailable;
      }
      const decision = this.resolveDecision(requestId, { ...answer.decision, ...(starts === undefined ? {} : { extensionStartChoices: starts }), requestId, nonce: entry.nonce, hmac: entry.expectedHmac }, "tailnet-surface", true, surface, true);
      const onlyRefusable = decision && entry.rendererRequest && allowedOnlyAtComputer(entry.rendererRequest);
      if (onlyRefusable) pageOnlyRefusals.set(decision, onlyRefusable);
      return decision && !isHostApprovalRejectedDecision(decision) ? "accepted" : unavailable;
    } finally {
      this.pageAnswers.delete(surface.surfaceId);
      updateApprovalSurface({ kind: "surface/detached", surface });
    }
  }

  hasRecentRequestedOutputResolution(requestId: string): boolean {
    const resolution = this.requestedOutputResolutions.get(requestId);
    // For a conversation's card only the page's answer makes the window's click a late one.
    return resolution !== undefined && Date.now() < resolution.expiresAt && (resolution.conversationId === undefined || resolution.by === "tailnet-surface");
  }

  private readonly ruleSaveTokens = new WeakMap<object, { requestId: string; entry: PendingEntry; before: string }>();
  private readonly approvedPolicyTransitions = new WeakMap<ApprovalDecision, { from: string; to: string }>();
  // The card each decided answer settled, for the stale-answer audit row.
  private readonly decidedCards = new WeakMap<ApprovalDecision, { requestId: string; sessionId: string }>();
  private readonly approvedPolicyMutations = new WeakMap<ApprovalDecision, ApprovalPolicyMutation>();
  private readonly authenticatedDirectoryAnswers = new WeakSet<ApprovalDecision>();
  private readonly exactSaveTokens = new WeakMap<object, { requestId: string; entry: PendingEntry; before: string }>();
  private readonly stagedAllowSaves = new WeakMap<ApprovalDecision, { save: StagedAllowSave; entry: PendingEntry }>();
  private readonly approvedBrowserSites = new WeakMap<ApprovalDecision, { sessionId: string; origin: string; choice: BrowserSiteChoice }>();

  private readonly scheduleFilesAnswers = new WeakSet<ApprovalDecision>();

  /** Whether the person at the card left the files switch on. Ave's own window only, once; any other answer is off. */
  consumeScheduleFilesAnswer(decision: ApprovalDecision): boolean {
    return this.scheduleFilesAnswers.delete(decision);
  }

  consumeBrowserSiteChoice(decision: ApprovalDecision, sessionId: string, origin: string): BrowserSiteChoice | undefined {
    const receipt = this.approvedBrowserSites.get(decision);
    this.approvedBrowserSites.delete(decision);
    return receipt?.sessionId === sessionId && receipt.origin === origin ? receipt.choice : undefined;
  }

  private readonly approvedSurfaceChoices = new WeakMap<ApprovalDecision, { sessionId: string; surface: UserOwnedSurface; choice: UserOwnedSurfaceChoice }>();

  consumeUserOwnedSurfaceChoice(decision: ApprovalDecision, sessionId: string, surface: UserOwnedSurface): UserOwnedSurfaceChoice | undefined {
    const selection = this.approvedSurfaceChoices.get(decision);
    this.approvedSurfaceChoices.delete(decision);
    return selection?.sessionId === sessionId && selection.surface === surface ? selection.choice : undefined;
  }

  /** Bind a successful exact-memory write to the same live card, never a renderer claim. */
  beginExactApprovalSave(requestId: string, before: string): object | undefined {
    const entry = this.pending.get(requestId);
    if (!entry) return undefined;
    const transition = entry.exactSaveTransition ??= { from: before, to: before, valid: true, saving: false, scope: "" };
    if (transition.saving || transition.to !== before) transition.valid = false;
    transition.saving = true;
    const token = Object.freeze({});
    this.exactSaveTokens.set(token, { requestId, entry, before });
    return token;
  }

  completeExactApprovalSave(token: object | undefined, after: string, scope: string): void {
    if (!token) return;
    const saved = this.exactSaveTokens.get(token);
    this.exactSaveTokens.delete(token);
    if (!saved || this.pending.get(saved.requestId) !== saved.entry) return;
    const transition = saved.entry.exactSaveTransition!;
    transition.saving = false;
    if (!isExactSaveStep(saved.before, after, scope)) transition.valid = false;
    transition.to = after;
    transition.scope = scope;
  }

  /** Record only the exact folder delta after its authenticated card's host-side grant succeeds. */
  recordApprovedDirectoryMutation(decision: ApprovalDecision, mutation: NonNullable<ApprovalPolicyMutation["directories"]>): void {
    const expectedChoice = mutation.scope === "session" ? "allow-session" : "allow-always";
    const canonical = (values: readonly string[]) => [...new Set(values)].sort();
    const expected = canonical([...mutation.from, mutation.directory]);
    if (!this.authenticatedDirectoryAnswers.has(decision) || decision.choice !== expectedChoice ||
        !mutation.directory || canonicalStringify(expected) !== canonicalStringify(canonical(mutation.to))) {
      throw new Error("Approval directory mutation was not authorized by this card");
    }
    this.authenticatedDirectoryAnswers.delete(decision);
    this.approvedPolicyMutations.set(decision, { ...this.approvedPolicyMutations.get(decision),
      directories: { ...mutation, from: canonical(mutation.from), to: canonical(mutation.to) } });
  }

  /** Consume native same-card mutation evidence; copies of a decision carry no proof. */
  consumeApprovalPolicyMutation(decision: ApprovalDecision): ApprovalPolicyMutation | undefined {
    const mutation = this.approvedPolicyMutations.get(decision);
    this.approvedPolicyMutations.delete(decision);
    return mutation;
  }

  /** Capture a live card before its host-validated rule save. Tokens never cross IPC. */
  beginApprovalRuleSave(requestId: string, before: string): object | undefined {
    const entry = this.pending.get(requestId);
    if (!entry) return undefined;
    const transition = entry.ruleSaveTransition ??= { from: before, to: before, valid: true, saving: false };
    if (transition.saving || transition.to !== before) transition.valid = false;
    transition.saving = true;
    const token = Object.freeze({});
    this.ruleSaveTokens.set(token, { requestId, entry, before });
    return token;
  }

  /** Complete only a successful, validated rule save; any other mutation breaks the chain. */
  completeApprovalRuleSave(token: object | undefined, after: string, scope?: "session" | "run" | "project" | "always"): void {
    if (!token) return;
    const saved = this.ruleSaveTokens.get(token);
    this.ruleSaveTokens.delete(token);
    if (!saved || this.pending.get(saved.requestId) !== saved.entry) return;
    const transition = saved.entry.ruleSaveTransition!;
    transition.saving = false;
    if (!isRuleSaveStep(saved.before, after, scope)) transition.valid = false;
    transition.to = after;
  }

  defersAllowSaves(requestId: string): boolean {
    return this.pending.get(requestId)?.defersAllowSaves === true;
  }

  hasHumanApprovalAnswer(decision: ApprovalDecision): boolean {
    const handle = answeredDecisionHandles.get(decision);
    if (handle === undefined) return false;
    const answer = answeredProvenanceRecord(handle);
    return answer.decision === "allow" && answer.answerer !== "headless-exec" &&
      answer.requestId === decision.requestId && answer.choice === decision.choice;
  }

  /** Hold one validated allow save on its live card. A second save is refused. */
  stageAllowSave(requestId: string, save: StagedAllowSave): boolean {
    const entry = this.pending.get(requestId);
    if (entry?.defersAllowSaves !== true || entry.stagedAllowSave !== undefined) return false;
    entry.stagedAllowSave = save;
    return true;
  }

  /** Spend the standing answer's rule-save use to write the card's held allow and record its mutation. */
  async commitStagedAllowSaves(decision: ApprovalDecision, answer: StandingAnswer, action: string, assertSaveCurrent?: () => void): Promise<
    | { readonly saved: boolean; readonly refusal?: string; readonly routeChanged?: never }
    | { readonly saved: false; readonly refusal?: never; readonly routeChanged: true }
  > {
    const staged = this.stagedAllowSaves.get(decision);
    if (!staged) return { saved: false };
    this.stagedAllowSaves.delete(decision);
    assertSaveCurrent?.();
    if (spendStandingAnswer(answer, "rule-save", action)?.decision !== decision) return { saved: false, refusal: POLICY_CHANGED_WHILE_PENDING };
    const { entry } = staged;
    let routeWithheld = false;
    const isLive = () => !this.lifetime.signal.aborted && !entry.turnSignal?.aborted &&
      isRemoteControllerBoundToSession(entry.remoteControllerAuthority, entry.sessionId);
    const result = await staged.save({
      refresh: () => refreshRemoteControllerBoundToSession(entry.remoteControllerAuthority, entry.sessionId),
      isCurrent: () => {
        if (!isLive()) return false;
        assertSaveCurrent?.();
        routeWithheld = !isIssuedConversationShellRouteCurrent(entry.hostShellExecutionPlan);
        return !routeWithheld;
      },
    });
    if (!result.ok) {
      // Only a save blocked by the issued route guard can restart authorization.
      if (routeWithheld && isLive()) return { saved: false, routeChanged: true };
      return { saved: false, refusal: result.error };
    }
    let mutation: ApprovalPolicyMutation;
    if (result.store === "rules") {
      if (!isRuleSaveStep(result.from, result.to, result.scope)) return { saved: true, refusal: POLICY_CHANGED_WHILE_PENDING };
      mutation = { permission: { from: result.from, to: result.to } };
    } else {
      if (!isExactSaveStep(result.from, result.to, result.scope)) return { saved: true, refusal: POLICY_CHANGED_WHILE_PENDING };
      mutation = { approvals: { from: result.from, to: result.to, scope: result.scope } };
    }
    this.approvedPolicyMutations.set(decision, { ...this.approvedPolicyMutations.get(decision), ...mutation });
    return { saved: true };
  }

  /** Audit the owner's verdict that a person's Allow answered a question the call no longer asks (pending-answer-policy.ts). No authority follows it. */
  recordStaleAnswer(decision: ApprovalDecision, outcome: StaleAnswerOutcome, _from: PermissionQuestion, _to: PermissionQuestion): void {
    const card = this.decidedCards.get(decision);
    if (!card) return;
    logPermissionEvent("approval_answer_stale", {
      requestId: permissionLogId(card.requestId, "uuid"),
      sessionId: permissionLogId(card.sessionId, "session"),
      choice: approvalLogChoice(decision.choice),
      reasonCode: permissionLogId(outcome),
    });
  }

  /** Consume the exact authenticated answer's same-card policy transition once. */
  allowsPolicyTransition(decision: ApprovalDecision, before: string, current: string): boolean {
    const transition = this.approvedPolicyTransitions.get(decision);
    this.approvedPolicyTransitions.delete(decision);
    return transition !== undefined && transition.from === before && transition.to === current;
  }
  private readonly lifetime = new AbortController();
  // Renderers that displayed a pending card, including a former owner after a conversation move. Settlement removes stale cards from each of them.
  private readonly refetchedBy = new Map<string, Set<SurfaceRef>>();
  private readonly settlementsOnRecovery = new WeakMap<SurfaceRef, Map<string, RequestedOutputCardResolution | undefined>>();
  // Null only for a gate built without any desktop surface (headless/tests).
  private readonly resolveSurface: ApprovalSurfaceResolver | null;
  // Timeout in milliseconds. Defaults to five minutes.
  /** A fixed wait that a caller gave this gate (tests); without one each card takes the person's setting when it opens. 0 never closes a card. */
  private readonly timeoutMs: number | undefined;
  // Active policy, replaceable at runtime via setPolicy.
  private currentPolicy: PolicyFile;
  // optional NotificationService — when supplied, the gate fires an `approval` system notification at the entry of `requestAndWait` so the user sees the prompt even if the window is backgrounded.
  private readonly notificationService?: NotificationService;
  private conversationTitleResolver?: (sessionId: string) => string;
  // Per-instance HMAC secret for confused-deputy defense. 32 random bytes generated at construction time. Never leaves the main process — used only to sign/verify the nonce that rides along with approval requests. A fresh key each boot naturally scopes replay protection to the current ApprovalGate lifetime.
  private readonly sessionKey: Buffer = randomBytes(32);

  // Host-internal observers of the pending set; see observePending.
  private readonly pendingObservers = new Set<PendingApprovalObserver>();
  private readonly conversationHoldListeners = new Set<() => void>();
  private conversationHoldNotificationScheduled = false;

  private readonly headlessDenied?: (requestId: string, toolName: string) => void;
  private readonly profileSignal?: () => AbortSignal | undefined;

  constructor(
    surface: SurfaceRef | ApprovalSurfaceResolver | null,
    initialPolicy?: PolicyFile,
    timeoutMs?: number,
    notificationService?: NotificationService,
    headlessExec?: { onDenied: (requestId: string, toolName: string) => void },
    profileSignal?: () => AbortSignal | undefined,
  ) {
    if (headlessExec && surface !== null) throw new Error("Headless approval mode requires no desktop surface");
    this.headlessDenied = headlessExec?.onDenied;
    this.profileSignal = profileSignal;
    this.resolveSurface = typeof surface === "function" || surface === null ? surface : () => surface;
    this.timeoutMs = timeoutMs;
    this.notificationService = notificationService;
    this.currentPolicy = initialPolicy ?? {
      version: 1,
      requireExplicitApproval: true,
      managed: false,
      updatedAt: new Date().toISOString(),
    };
  }

  setConversationTitleResolver(resolve: (sessionId: string) => string): void {
    this.conversationTitleResolver = resolve;
  }

  private notificationBody(request: ApprovalRequest): string {
    const action = approvalActionSummary({
      ...request,
      args: maskArgsForDisplay(request.args, new Set<string>()),
      ...(request.target?.filePath ? { target: { filePath: maskSensitiveData(request.target.filePath).masked } } : {}),
      ...(request.outOfAllowedDir ? { outOfAllowedDir: {
        ...request.outOfAllowedDir,
        candidatePath: maskSensitiveData(request.outOfAllowedDir.candidatePath).masked,
      } } : {}),
    }, t, { maxCharacters: 30 });
    const segment = (value: string): string => {
      const characters = [...maskSensitiveData(value).masked];
      return characters.length > 30 ? characters.slice(0, 29).join("") + "…" : characters.join("");
    };
    const maskedAction = maskSensitiveData(action).masked;
    if (request.sessionId === undefined) return maskedAction;
    const title = request.sessionId === undefined ? ""
      : this.conversationTitleResolver?.(request.sessionId)
        ?? resolveConversationTitle({ sessionId: request.sessionId }, t);
    // The origin belongs to the request, not the title: the title names the root conversation's latest message, while a staged origin can come from a sub-agent or from staged guidance inside a typed turn.
    const staged = stagedOriginForInput(request.trustOrigin);
    return staged
      ? t("be_approvalGate.stagedConversationNotification", { action: maskedAction, origin: t(staged.labelKey), title: segment(title) })
      : t("be_approvalGate.conversationNotification", { action: maskedAction, title: segment(title) });
  }

  // Replace the runtime policy immediately from the ave:policy:set IPC handler.
  setPolicy(p: PolicyFile): void {
    this.currentPolicy = p;
  }

  // Register a host-internal observer of parked approvals. Returns the unsubscribe. See PendingApprovalView for what an observer receives and why registration is the only way to receive it.
  observePending(observer: PendingApprovalObserver): () => void {
    this.pendingObservers.add(observer);
    return () => {
      this.pendingObservers.delete(observer);
    };
  }

  /** Read the answerable cards for an authorized holder without registering another recipient. */
  hasConversationInputHold(contents: SurfaceRef | null, ownsSession: (sessionId: string) => boolean): boolean {
    for (const entry of this.pending.values()) {
      if (entry.sessionId === undefined || !ownsSession(entry.sessionId) || !entry.rendererRequest) continue;
      if (entry.kind === "extension-start" && entry.trustedWindowsStartIds === undefined) continue;
      if (contents && this.isRendererOwner(entry, contents)) return true;
    }
    return false;
  }

  onConversationInputHoldChanged(listener: () => void): () => void {
    this.conversationHoldListeners.add(listener);
    return () => { this.conversationHoldListeners.delete(listener); };
  }

  private notifyConversationInputHoldChanged(): void {
    if (this.conversationHoldNotificationScheduled || this.conversationHoldListeners.size === 0) return;
    this.conversationHoldNotificationScheduled = true;
    queueMicrotask(() => {
      this.conversationHoldNotificationScheduled = false;
      for (const listener of [...this.conversationHoldListeners]) {
        try { listener(); } catch { /* Queue scheduling cannot affect an approval. */ }
      }
    });
  }

  get isHeadlessExec(): boolean {
    return this.headlessDenied !== undefined;
  }

  // Fan one parked request out to observers; a throwing observer is inert.
  private notifyPendingParked(view: PendingApprovalView): void {
    for (const observer of [...this.pendingObservers]) {
      try {
        presentApproval(() => observer.onPending(view));
      } catch {
        // An observer failure must never alter approval flow.
      }
    }
  }

  // Tell the renderer one request is no longer answerable — see IPC_APPROVAL_SETTLED. Announced for EVERY settlement, including the renderer's own answer: an announcement the renderer has already acted on costs it a set lookup, and a closed list of "which settlements get announced" would be one more thing to keep in step with every caller of `settle`. The renderer reconciles rather than obeys — a request whose answer is in flight there is left to the answer.
  private announceSettledToRenderer(requestId: string, targets: ReadonlyArray<SurfaceRef | null>, resolvedBy?: RequestedOutputCardResolution): void {
    for (const target of new Set(targets)) {
      try {
        if (target) approvalCardDelivery().retireApproval(target, requestId, resolvedBy);
      } catch {
        // A renderer that went away between the check above and the send has no card left to take down. Nothing else depends on this reaching it.
      }
    }
  }

  private announceSettlementOnRecovery(
    target: SurfaceRef,
    requestId: string,
    resolvedBy?: RequestedOutputCardResolution,
  ): void {
    if (!isApprovalRendererUnresponsive(target)) {
      this.announceSettledToRenderer(requestId, [target], resolvedBy);
      return;
    }
    const deferred = this.settlementsOnRecovery.get(target);
    if (deferred) {
      deferred.set(requestId, resolvedBy);
      return;
    }
    const settlements = new Map([[requestId, resolvedBy]]);
    this.settlementsOnRecovery.set(target, settlements);
    void approvalCardDelivery().waitForRecovery(target, this.lifetime.signal).catch(() => false).then(recovered => {
      this.settlementsOnRecovery.delete(target);
      if (!recovered || this.lifetime.signal.aborted) return;
      for (const [id, resolution] of settlements) this.announceSettledToRenderer(id, [target], resolution);
    });
  }

  // The currently registered renderer, or null. Run kinds and visible chat holders do not imply ownership.
  private liveSurfaceFor(sessionId: string | undefined): SurfaceRef | null {
    const surface = this.resolveSurface?.(sessionId) ?? null;
    return registeredSurface(surface, true);
  }

  /** The window that answers a card: the one that shows its conversation, here or on a paired computer. */
  private cardSurface({ sessionId }: Pick<ApprovalRequest, "sessionId">): SurfaceRef | null {
    return this.liveSurfaceFor(sessionId);
  }

  /** The card as at this computer, but for changes of rules: from a paired one it saves only a rule it offers, and none that lets a command run without isolation. */
  private cardFor(surface: SurfaceRef, request: ApprovalRequest): ApprovalRequest {
    if (!isRemoteSurface(surface)) return request;
    return { ...request, offeredRulesOnly: true, ...(runsWithoutIsolation(request) && { noSavedAllow: true }) };
  }

  /** A sending error is thrown at once: the caller then refuses the request. */
  private present(surface: SurfaceRef, request: ApprovalRequest, signal: AbortSignal): Promise<void> {
    return Promise.resolve(requireApprovalCardPresenters().presentApprovalCard(surface, this.cardFor(surface, request), signal));
  }

  /** The remote connection that holds an allow of a command without isolation, or of the person's own browser or terminal, answered over it. */
  connectionHolding(requestId: string, surface: SurfaceRef | undefined): RemoteControllerAuthority | undefined {
    const entry = this.pending.get(requestId);
    return entry !== undefined && (runsWithoutIsolation(entry) || entry.userOwnedSurface !== undefined) ? connectionOf(surface) : undefined;
  }

  /** Whether a conversation open on a paired computer waits for a card that is answered at this one. */
  waitsAtThisComputer(isConversation: (sessionId: string) => boolean): boolean {
    return [...this.pending.values()].some((entry) => {
      const sessionId = conversationOf(entry);
      return sessionId !== undefined && entry.rendererRequest !== undefined && entry.projectDelivery === undefined && isConversation(sessionId)
        && isRemoteSurface(this.liveSurfaceFor(sessionId)) && !isRemoteSurface(entry.unattributedOwner ?? this.cardSurface(entry));
    });
  }

  hasRemoteToolApprovalRecipient(sessionId: string | undefined, authority: RemoteControllerAuthority | undefined): boolean {
    if (!sessionId || !authority || this.lifetime.signal.aborted || !isRemoteControllerBoundToSession(authority, sessionId)) return false;
    return this.pagePresent(sessionId, authority) || [...this.pendingObservers].some(observer => observer.canReceiveToolApproval?.(sessionId, authority) === true);
  }

  /** Whether a paired page shows the conversation and may answer its cards, whoever sent the turn. */
  hasPageRecipient(sessionId: string | undefined): boolean {
    return this.pagePresent(sessionId);
  }

  hasToolApprovalRecipient(sessionId: string | undefined): boolean {
    if (this.lifetime.signal.aborted) return false;
    const project = this.resolveSurface?.projectOf?.(sessionId);
    return this.liveSurfaceFor(sessionId) !== null || project !== undefined && this.projectRecipient(project) !== null;
  }

  // A live but hung renderer still counts as attended for permission routing.
  hasUnresponsiveToolApprovalRecipient(sessionId: string | undefined): boolean {
    if (this.lifetime.signal.aborted) return false;
    const project = this.resolveSurface?.projectOf?.(sessionId);
    const recipient = project === undefined ? this.liveSurfaceFor(sessionId) : this.projectRecipient(project);
    return recipient !== null && isApprovalRendererUnresponsive(recipient);
  }

  private projectRecipient(project: WorkBoardApprovalProject): SurfaceRef | null {
    const candidate = registeredSurface(this.resolveSurface?.findProjectRecipient?.(project.projectRoot), true);
    return candidate && this.resolveSurface?.projectAllows?.(candidate, project.projectRoot) ? candidate : null;
  }

  private ownsProjectDelivery(delivery: NonNullable<PendingEntry["projectDelivery"]>, recipient: SurfaceRef): boolean {
    return sameSurface(delivery.recipient, recipient) && this.resolveSurface?.projectAllows?.(recipient, delivery.project.projectRoot) === true;
  }

  private refuseUnresponsiveDelivery(requestId: string, entry: PendingEntry, recipient: SurfaceRef): boolean {
    if (!isApprovalRendererUnresponsive(recipient)) return false;
    if (this.pending.get(requestId) === entry) {
      this.pending.delete(requestId);
      clearTimeout(entry.timer);
      entry.resolve(unresponsiveRecipientDecision(requestId), recipient);
    }
    return true;
  }

  private sendProjectRequest(entry: PendingEntry, recipient: SurfaceRef, parked: boolean): void {
    const delivery = entry.projectDelivery;
    if (!delivery || !entry.rendererRequest) return;
    if (this.refuseUnresponsiveDelivery(entry.rendererRequest.id, entry, recipient)) return;
    const card = { ...entry.rendererRequest, workBoardProjectApproval: { ...delivery.project, parked } };
    delivery.recipient = recipient;
    entry.rendererRequest = card;
    const failed = (error: unknown) => {
      // Keep the signed request parked if its renderer disappears during delivery.
      if (delivery.recipient === recipient) delivery.recipient = null;
      this.settleUnattendedPresentationFailure(card.id, entry, error);
    };
    try {
      void Promise.resolve(requireApprovalCardPresenters().presentApprovalCard(recipient, card, entry.presentationSignal)).catch(failed);
    } catch (error) { failed(error); }
  }

  /** Reconcile after a main window changes its selected project. */
  reconcileWorkBoardProjectApprovals(): void {
    for (const [id, entry] of this.pending) {
      const delivery = entry.projectDelivery;
      if (!delivery || !entry.rendererRequest) continue;
      const previous = delivery.recipient;
      if (previous && this.ownsProjectDelivery(delivery, previous)) continue;
      delivery.recipient = null;
      if (previous) this.announceSettledToRenderer(id, [previous]);
      const recipient = this.projectRecipient(delivery.project);
      if (recipient) this.sendProjectRequest(entry, recipient, true);
    }
  }

  // Fan one settlement out to observers; a throwing observer is inert.
  private notifyPendingSettled(
    requestId: string,
    decision: ApprovalDecision,
  ): void {
    for (const observer of [...this.pendingObservers]) {
      try {
        observer.onSettled(requestId, decision);
      } catch {
        // An observer failure must never alter approval flow.
      }
    }
  }

  private denyUnattendedApproval(
    requestId: string,
    fields: ApprovalAuditFields & { sessionId?: string | undefined },
    reasonCode: NonNullable<ApprovalDecision["reasonCode"]>,
    _executionPlan?: HostShellExecutionPlanAuditProjection,
  ): ApprovalDecision {
    logPermissionEvent("approval_response_refused", {
      requestId: permissionLogId(requestId, "uuid"),
      sessionId: permissionLogId(fields.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
      reasonCode: permissionLogId(reasonCode),
    });
    return markHostApprovalRejectedDecision({ requestId, choice: "deny-once", reasonCode, rememberPattern: t("reasonCodes.unattended-approval-denied") });
  }

  private settleUnattendedPresentationFailure(requestId: string, entry: PendingEntry, error: unknown): ApprovalDecision | undefined {
    if (!(error instanceof UnattendedApprovalPresentationError) || this.pending.get(requestId) !== entry) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    const decision = this.denyUnattendedApproval(requestId, entry, error.reasonCode, entry.executionPlan);
    entry.resolve(decision);
    return decision;
  }

  // Send an approval request to the renderer and wait for the response. ConversationLoop.executeOne awaits this and blocks the turn. The requireExplicit field controls renderer dismiss behavior.
  async requestAndWait(req: ApprovalRequestInput): Promise<ApprovalDecision> {
    const defersAllowSaves = pendingAnswerDefersAllowSaves(req, this);
    // Background callers may have no turn. Bind each card and its staged rule
    // save to the profile that admitted it, even if the gate survives recovery.
    const owner = this.profileSignal?.();
    const turnSignal = owner && req.abortSignal
      ? AbortSignal.any([req.abortSignal, owner]) : owner ?? req.abortSignal;
    const routeSignal = issuedConversationShellRouteSignal(req.hostShellExecutionPlan);
    const abortSignal = routeSignal && turnSignal
      ? AbortSignal.any([turnSignal, routeSignal]) : routeSignal ?? turnSignal;
    const isAborted = () => this.lifetime.signal.aborted || abortSignal?.aborted === true;
    // Cancellation is a host outcome even before a card has an owner or a pending entry.
    const denyForAbortedTurn = (_fields: ApprovalAuditFields = req, _plan?: HostShellExecutionPlanAuditProjection): ApprovalDecision => {
      const reason: unknown = this.lifetime.signal.aborted ? this.lifetime.signal.reason : abortSignal?.reason;
      logPermissionEvent("approval_cancelled", {
        reasonCode: isHostExitAbort(reason) ? "host-shutdown"
          : reason instanceof ConversationShellRouteChangedError ? "conversation-route-changed" : "turn-abort",
        requestId: permissionLogId(req.id, "uuid"),
        sessionId: permissionLogId(req.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
        tool: permissionLogId(req.toolName),
        trustOrigin: req.trustOrigin,
      });
      return hostCancellationDecision(req.id);
    };
    const rejectBeforeAnswer = (rememberPattern?: string, fields?: ApprovalAuditFields, plan?: HostShellExecutionPlanAuditProjection): ApprovalDecision =>
      isAborted() ? denyForAbortedTurn(fields, plan) : markHostApprovalRejectedDecision({
        requestId: req.id, choice: "deny-once", ...(rememberPattern === undefined ? {} : { rememberPattern }),
      });
    assertEgressHostRequestShape(req);
    assertExtensionStartRequestShape(req);
    const unattended = approvalPresentationDenial();
    if (unattended && !isAborted()) return this.denyUnattendedApproval(req.id, req, unattended);
    if (req.browserSite !== undefined && (browserOrigin(req.browserSite) !== req.browserSite || !req.sessionId || req.source !== "builtin" || req.forceExplicit !== true || req.durableApprovalRecordAllowed !== false || req.evaluationContext?.headless === true)) {
      return rejectBeforeAnswer();
    }
    if (this.lifetime.signal.aborted) return hostCancellationDecision(req.id);
    const {
      forceExplicit: requestedForceExplicit = false,
      ownerUnattended = false,
      toolApprovalWait,
      durableApprovalRecordAllowed: requestedDurableApprovalRecordAllowed,
      hostShellExecutionPermitBinding,
      processCwd,
      floorSessionAllowed: requestedFloorSessionAllowed,
      floorSessionPolicyEpoch,
      shellConversationSubject,
      shellConversationPolicyEpoch,
      answerSessionId,
      hostTerminal,
      hostTerminalAfterExternalContent: _requestedAfterExternalContent,
      homeFolderRefused: _requestedHomeFolderRefused,
      userOwnedSurface: requestedUserOwnedSurface,
      userOwnedSurfaceReviewFallback: requestedSurfaceReviewFallback,
      reasonCode: requestedReasonCode,
      humanOnlyFloor: _requestedHumanOnlyFloor,
      manualRerunApproval: _requestedManualRerunApproval,
      executionPlan: requestedExecutionPlan,
      executionCwd: _requestedExecutionCwd,
      sandboxCapability: requestedSandboxCapability,
      remoteControllerOrigin,
      remoteControllerAuthority,
      abortSignal: _callerAbortSignal,
      onSettled,
      childProvenance,
      requestingAgentTitle: _requestedAgentTitle,
      requestingComputer: _requestedComputer,
      runStage: _requestedRunStage,
      workBoardProjectApproval: _requestedProjectApproval,
      requestedOutputCard: _requestedOutputCard,
      appControlCard: requestedAppControlCard,
      reviewerOutcome,
      reviewerApprovalBasis,
      approvalRuleBasis,
      readjudicationBasis,
      readjudication: _requestedReadjudication,
      verifiedShellCommand,
      hostShellExecutionPlan,
      gitBashRuleEnvironment,
      invocationToolUseId,
      ...request
    } = req as ApprovalRequestInput & { humanOnlyFloor?: unknown; requestingComputer?: unknown; manualRerunApproval?: unknown; hostTerminalAfterExternalContent?: unknown; homeFolderRefused?: unknown; requestingAgentTitle?: unknown; runStage?: unknown; workBoardProjectApproval?: unknown; readjudication?: unknown; requestedOutputCard?: unknown };
    if (toolApprovalWait !== undefined && !isIssuedToolApprovalWait(toolApprovalWait)) {
      return rejectBeforeAnswer("Approval execution budget was not issued by the host");
    }
    if (!isRemoteControllerBoundToSession(remoteControllerAuthority, req.sessionId)) {
      return isAborted() ? denyForAbortedTurn() : hostControllerRevokedDecision(req.id);
    }
    if (remoteControllerOrigin !== undefined && remoteControllerOrigin !== remoteControllerAuthority?.kind) {
      return rejectBeforeAnswer(REMOTE_CONTROLLER_REFUSAL);
    }
    const outputInvocation = req.sessionId === undefined ? undefined : this.requestedOutputInvocations.get(req.sessionId);
    const requestedOutput = outputInvocation && req.category === "tool" && (req.kind === undefined || req.kind === "tool")
      && invocationToolUseId === outputInvocation.binding.outputId && req.toolName === outputInvocation.toolName && req.source === outputInvocation.source
      && req.browserSite === undefined && requestedUserOwnedSurface === undefined && hostTerminal === undefined && hostShellExecutionPermitBinding === undefined
      ? outputInvocation : undefined;
    const appControlCard = isIssuedAppControlCardMark(requestedAppControlCard) && req.category === "agent-action" && req.kind === "agent-action"
      && req.sessionId === undefined && req.allowedChoices?.every(choice => choice === "allow-once" || choice === "deny-once") === true;
    let outputCard: RequestedOutputCardContent | undefined;
    if (requestedOutput) {
      requestedOutput.recordWinner(undefined);
      if (requestedOutput.signal.aborted || !requestedOutput.canExecute()) return rejectBeforeAnswer(NO_APPROVER_MESSAGE);
      const { filePath: target, canonicalPath: canonicalTarget } = req.target ?? {};
      const { serviceEndpoint } = requestedOutput;
      const endpointUrl = serviceEndpoint === undefined || !URL.canParse(serviceEndpoint) ? undefined : new URL(serviceEndpoint);
      let argsText: string | undefined;
      try {
        const serialized = exactCanonicalStringify(req.args);
        if (requestedOutputArgsError(req.args, serialized) === undefined) argsText = formatApprovalArgs(req.args);
      } catch { /* A value that cannot be represented in JSON cannot be sent for consent. */ }
      if (argsText === undefined || (serviceEndpoint !== undefined && (!endpointUrl || endpointUrl.username || endpointUrl.password || endpointUrl.search || endpointUrl.hash))
        || ![requestedOutput.toolName, requestedOutput.ownerId, target, canonicalTarget, serviceEndpoint].every(value => value === undefined || isExactApprovalText(value))) {
        requestedOutput.refuseDisplay();
        return rejectBeforeAnswer(t("reasonCodes.output-args-not-displayable"));
      }
      outputCard = { toolName: req.toolName, ownerId: requestedOutput.ownerId, argsText,
        ...(serviceEndpoint === undefined ? {} : { serviceEndpoint }),
        ...(target === undefined ? {} : { target }), ...(canonicalTarget === undefined ? {} : { canonicalTarget }) };
    }
    const ruleAsk = pendingRuleAsk(req, this);
    // A helper of a conversation answers to it, so its card offers what the conversation's own does; any other child asks for once.
    const forceExplicit = ruleAsk !== undefined || requestedForceExplicit || childProvenance !== undefined && answerSessionId === undefined || requestedOutput !== undefined;
    if ((requestedUserOwnedSurface !== undefined && (!isUserOwnedSurface(requestedUserOwnedSurface) || !req.sessionId)) ||
      (requestedSurfaceReviewFallback !== undefined && (requestedSurfaceReviewFallback !== true || requestedUserOwnedSurface === undefined))) {
      return rejectBeforeAnswer("Invalid user-owned surface approval");
    }
    // A card the host forces to the person may still offer the conversation, never always; every other reason to force a card keeps it at once.
    const conversationAnswerOffered = ruleAsk === undefined && requestedOutput === undefined && (childProvenance === undefined || answerSessionId !== undefined)
      && req.allowedChoices?.includes("allow-session") === true && !req.allowedChoices.includes("allow-always");
    const userOwnedSurface = !forceExplicit && req.category === "tool" && (req.kind === undefined || req.kind === "tool" || req.kind === "out-of-allowed-dir")
      ? requestedUserOwnedSurface : undefined;
    if (requestedUserOwnedSurface !== undefined && req.evaluationContext?.headless === true) {
      return rejectBeforeAnswer(NO_APPROVER_MESSAGE);
    }
    const suppliedExecutionPlan = requestedExecutionPlan === undefined
      ? undefined
      : isIssuedHostShellExecutionPlanAuditProjection(requestedExecutionPlan)
        ? requestedExecutionPlan
        : undefined;
    if (requestedExecutionPlan !== undefined && suppliedExecutionPlan === undefined) {
      // Never copy a structural lookalike into an IPC payload or an audit row: even additional fields on an otherwise plausible object could leak the private Plan-B binding/action context.
      logPermissionEvent("approval_execution_plan_invalid", {
        requestId: permissionLogId(req.id, "uuid"),
        sessionId: permissionLogId(req.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
        tool: permissionLogId(req.toolName),
        trustOrigin: req.trustOrigin,
      }, "warn");
      return rejectBeforeAnswer("execution plan projection was not issued by the host");
    }

    const requestedChoices = req.allowedChoices;
    const verdictAtApproval = resolveUserApprovalVerdict(req);
    const hasOneShotApprovalChoiceContract =
      requestedChoices?.length === 2 &&
      requestedChoices.includes("allow-once") &&
      requestedChoices.includes("deny-once");
    // Exact one-shot requests are never eligible for a durable user-approval record. Treat this as an invariant instead of a caller preference: a future emitter must not be able to widen a per-invocation decision by setting the host-only option to `true`.
    const durableApprovalRecordAllowed =
      userOwnedSurface === undefined && !forceExplicit &&
      !hasOneShotApprovalChoiceContract &&
      requestedDurableApprovalRecordAllowed !== false;
    const hasOneShotHostShellApprovalContract =
      forceExplicit === true &&
      (hasOneShotApprovalChoiceContract || ruleAsk !== undefined);
    const rawShellArgs = req.args && typeof req.args === "object" && !Array.isArray(req.args)
      ? req.args as Record<string, unknown> : undefined;
    // A regular builtin command dock may save an escape rule and then answer allow-once. Its native action still uses the same authenticated receipt.
    if (hostTerminal !== undefined && (req.toolName !== "terminal_run" || req.source !== "builtin" || req.toolCategory !== "shell"
      || requestedDurableApprovalRecordAllowed !== false || req.sessionId !== hostTerminal.sessionId || typeof rawShellArgs?.command !== "string" || rawShellArgs.command !== hostTerminal.command)) {
      throw new Error("approval: host terminal binding does not describe this request");
    }
    const hasShellRuleApprovalContract = !forceExplicit && requestedChoices === undefined &&
      req.source === "builtin" && (req.toolName === "bash" || req.toolName === "powershell" || hostTerminal !== undefined) && req.toolCategory === "shell" &&
      req.category === "tool" && (req.kind === undefined || req.kind === "tool");
    const hasHostShellApprovalContract = hasOneShotHostShellApprovalContract || hasShellRuleApprovalContract;
    // A terminal types into an existing shell, so its sealed host route carries a plan without a spawn permit binding.
    const terminalFloorPlan = hostTerminal !== undefined && hostShellExecutionPlan?.executionRequest === "host" &&
      isCurrentIssuedHostShellExecutionPlan(hostShellExecutionPlan) ? hostShellExecutionPlan : undefined;
    const floorSessionPlan = hostTerminal !== undefined
      ? terminalFloorPlan
      : req.toolName === "bash" || req.toolName === "powershell" ? hostShellExecutionPermitBinding?.plan : undefined;
    const floorSessionGrant: PendingEntry["floorSessionGrant"] = requestedFloorSessionAllowed === true && hasOneShotHostShellApprovalContract &&
      floorSessionPolicyEpoch !== undefined && floorSessionPlan !== undefined &&
      requiresUnsandboxedShellAsk(floorSessionPlan) &&
      typeof req.sessionId === "string" && req.sessionId.length > 0 && req.source === "builtin" && req.toolCategory === "shell" &&
      req.category === "tool" && (req.kind === undefined || req.kind === "tool")
      ? Object.freeze({ code: "sandbox-unavailable" as const, policyEpoch: floorSessionPolicyEpoch, plan: floorSessionPlan })
      : undefined;
    const shellConversationGrant: PendingEntry["shellConversationGrant"] = shellConversationSubject !== undefined &&
      shellConversationPolicyEpoch !== undefined && hostTerminal === undefined && requestedUserOwnedSurface === undefined &&
      (req.toolName === "bash" || req.toolName === "powershell") && typeof req.sessionId === "string" && req.sessionId.length > 0 &&
      req.source === "builtin" && req.toolCategory === "shell" && req.category === "tool" && (req.kind === undefined || req.kind === "tool")
      ? Object.freeze({ subject: shellConversationSubject, policyEpoch: shellConversationPolicyEpoch })
      : undefined;
    if (
      hostShellExecutionPermitBinding !== undefined &&
      (
        !hasHostShellApprovalContract ||
        !matchesHostShellExecutionPermitBindingRequest(
          request,
          hostShellExecutionPermitBinding,
        )
      )
    ) {
      // Do not expose the host-only binding to the renderer, and do not retain it in pending state. A UI request that differs from the bound plain spawn must never mint a receipt, even after an authenticated response.
      logPermissionEvent("approval_host_shell_binding_mismatch", {
        requestId: permissionLogId(req.id, "uuid"),
        sessionId: permissionLogId(req.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
        tool: permissionLogId(req.toolName),
        trustOrigin: req.trustOrigin,
      }, "warn");
      return rejectBeforeAnswer("host shell approval binding did not match displayed request");
    }
    const oneShotPermitBinding =
      hostShellExecutionPermitBinding !== undefined &&
      hasHostShellApprovalContract
        ? Object.freeze({
            ...hostShellExecutionPermitBinding,
            allowedDirectories: Object.freeze([...hostShellExecutionPermitBinding.allowedDirectories]),
          })
        : undefined;
    const boundExecutionPlan = oneShotPermitBinding === undefined
      ? undefined
      : getHostShellExecutionPlanAuditProjection(oneShotPermitBinding.plan);
    if (
      boundExecutionPlan !== undefined &&
      suppliedExecutionPlan !== undefined &&
      suppliedExecutionPlan !== boundExecutionPlan
    ) {
      // A Plan-B display must describe the exact host-sealed plan behind the hidden permit. Do not allow a second, even host-issued, projection to make the user approve a different substrate.
      logPermissionEvent("approval_execution_plan_mismatch", {
        requestId: permissionLogId(req.id, "uuid"),
        sessionId: permissionLogId(req.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
        tool: permissionLogId(req.toolName),
        trustOrigin: req.trustOrigin,
      }, "warn");
      return rejectBeforeAnswer("execution plan did not match the host shell binding", request, boundExecutionPlan);
    }
    const executionPlanAudit = boundExecutionPlan ?? suppliedExecutionPlan;
    if (this.hasUnresponsiveToolApprovalRecipient(req.sessionId)) {
      return isAborted() ? denyForAbortedTurn(request, executionPlanAudit) : unresponsiveRecipientDecision(req.id);
    }
    const gitBashHost = isGitBashHostPlan(executionPlanAudit);
    const atPage = this.pagePresent(req.sessionId, remoteControllerAuthority);
    if (gitBashHost && (this.isHeadlessExec && !atPage || req.evaluationContext?.headless ||
        (ownerUnattended || sessionAuthorityWithheld()) && !this.hasToolApprovalRecipient(req.sessionId) ||
        !atPage && !isRemoteConnection(remoteControllerAuthority) && (remoteControllerAuthority !== undefined || isRemoteUserOrigin(req.trustOrigin)))) {
      return rejectBeforeAnswer(NO_APPROVER_MESSAGE, request, executionPlanAudit);
    }
    const gitBashPlan = gitBashHost ? oneShotPermitBinding?.plan : undefined;
    let shellDirectory: ShellApprovalDirectory | undefined;
    if (req.source === "builtin" && req.toolCategory === "shell" &&
      (req.toolName === "bash" || req.toolName === "powershell")) {
      if (!PROCESS_CWD_CARD_KINDS[req.kind ?? "tool"]) {
        throw new Error("approval: shell card has a card kind that cannot bind a working directory");
      }
      if (processCwd && "guestRoute" in processCwd) {
        if (!isIssuedExecutionPlan(processCwd.guestRoute) || !isBrokerGuestRoutePlan(processCwd.guestRoute) ||
          req.toolName !== "bash" || hostShellExecutionPermitBinding !== undefined) {
          throw new Error("approval: shell guest route was not issued for this request");
        }
      } else {
        if (processCwd === undefined || !matchesHostShellExecutionPermitBindingRequest(request, processCwd.directory.binding)) {
          throw new Error("approval: shell card is missing its working directory binding");
        }
        shellDirectory = processCwd.directory;
      }
    }
    const deliveryProject = this.resolveSurface?.projectOf?.(req.sessionId);
    if (outputInvocation && !requestedOutput && deliveryProject !== undefined && !this.projectRecipient(deliveryProject)) {
      return rejectBeforeAnswer(NO_APPROVER_MESSAGE);
    }
    if (executionPlanAudit?.executionRequest === "host" || gitBashHost) {
      const hasDesktopDelivery = deliveryProject !== undefined
        || this.liveSurfaceFor(req.sessionId) !== null;
      if (oneShotPermitBinding === undefined || !hasDesktopDelivery) {
        return rejectBeforeAnswer(!hasDesktopDelivery
          ? NO_APPROVER_MESSAGE
          : "explicit host execution requires a local desktop approval", request, executionPlanAudit);
      }
    }

    // Sandbox capability injection is scoped to the tool-execution approval surface. Non-execution surfaces (out-of-allowed-dir directory confirm, agent-action/mode-change config asks) have no sandbox row in their DOM and showing "isolation: none" on a config change is misleading because no tool will run. The injection guard checks BOTH `kind` AND `toolCategory`: - `kind === "out-of-allowed-dir"` → no injection - `kind === "agent-action"` → no injection - `toolCategory === "meta"` → no injection (catches mode-change asks that default `kind` to "tool") - else (tool execution) → inject Caller-supplied capability is always preserved (`??` semantics).
    const isExecutionKind =
      (req.kind === undefined ||
        req.kind === "tool") &&
      req.toolCategory !== "meta";
    const displayedSandboxCapability = requestedSandboxCapability ??
      (isExecutionKind && req.source !== undefined
        ? resolveReviewerSandboxCapability(req.source, req.toolName)
        : undefined);
    const canRememberRequest = durableApprovalRecordAllowed &&
      (req.kind === undefined || req.kind === "tool") && req.category === "tool" &&
      !forceExplicit &&
      (requestedChoices === undefined || requestedChoices.includes("allow-always"));
    const assessmentUnavailable = reviewerOutcome === "unavailable" || reviewerOutcome === "error" ||
      reviewerOutcome === "timeout" || reviewerOutcome === "malformed";
    const unreviewed = reviewerOutcome === undefined || reviewerOutcome === "host-determined";
    const verifiedApprovalBasis = canRememberRequest && req.evaluationContext?.headless === false
      ? unreviewed && matchesApprovalRuleBasis(approvalRuleBasis, req)
        ? approvalRuleBasis
        : assessmentUnavailable && matchesReviewerApprovalBasis(reviewerApprovalBasis, req)
          ? reviewerApprovalBasis
          : undefined
      : undefined;
    const riskCeilingAtApproval = verifiedApprovalBasis?.ruleVerdict;
    // One-shot requests never persist a working-directory identity. Do not make their approval depend on validating an unrelated persistent-store scope.
    const boundShellCwd = shellDirectory?.binding.cwdIdentity?.realpath;
    const { workingDirectory, persistentAllowAllowed, readjudication, shellRule, shellRuleProjectRoot, gitBashExecutable } = withLocalityDecision(() => {
      const shellRuleCwd = boundShellCwd ?? req.evaluationContext?.executionCwd;
      const workingDirectory = canRememberRequest
        ? verifiedApprovalBasis?.workingDirectory ?? (shellRuleCwd
            ? captureApprovalWorkingDirectory(
              shellRuleCwd, req.approvalMemory?.kind === "key" ? req.approvalMemory.key : undefined,
            ) : undefined)
        : undefined;
      const persistentAllowAllowed = canRememberRequest && workingDirectory !== undefined;
      const readjudication = persistentAllowAllowed && verdictAtApproval === "high" &&
        req.source === "plugin" && req.evaluationContext?.headless === false &&
        !assessmentUnavailable && matchesPluginReadjudicationBasis(readjudicationBasis, req)
        ? Object.freeze({ ...readjudicationBasis.evidence }) : undefined;
      // Ordinary shell cards may save a rule; forced one-shot cards cannot create remembered authority.
      const shellRuleSaveAllowed = hasShellRuleApprovalContract && !hasOneShotApprovalChoiceContract || floorSessionGrant !== undefined;
      const shellRuleDialect = req.toolName === "bash" || req.toolName === "powershell" ? req.toolName : undefined;
      if (hostTerminal !== undefined && rawShellArgs?.command !== hostTerminal.command) throw new Error("approval: host terminal command does not match the request");
      const builtShellRule = userOwnedSurface !== undefined || hostTerminal !== undefined ? undefined : req.source === "builtin" && shellRuleDialect !== undefined &&
        (req.kind === undefined || req.kind === "tool") && req.category === "tool" &&
        typeof rawShellArgs?.command === "string" && shellRuleCwd
        ? buildShellRuleApproval(shellRuleDialect, rawShellArgs.command, shellRuleCwd, {
          allow: gitBashHost ? gitBashRuleEnvironment !== undefined && boundShellCwd !== undefined &&
            exactRulePassesUnsandboxedShellAsk(gitBashPlan) : shellRuleSaveAllowed,
          // A forced one-shot card cannot create remembered authority.
          deny: !forceExplicit,
        }, req.sessionId, verifiedShellCommand, gitBashPlan ?? hostShellExecutionPlan)
        : undefined;
      // The floor's session allow covers this conversation's later shells and hooks on this floor, saved by the host from the pending card: no rule text, no project or global rule.
      const terminalFloorContext = hostTerminal !== undefined && floorSessionGrant !== undefined ? {
        dialect: hostTerminal.shell === "pwsh" ? "powershell" as const : "bash" as const,
        denyRule: null,
        denyAllowed: false,
        projectCwd: hostTerminal.physicalCwd,
        projectRoot: hostTerminal.physicalCwd,
      } : undefined;
      const floorRuleContext = builtShellRule ?? terminalFloorContext;
      const gitBashExecutable = gitBashHost && builtShellRule?.persistentAllowed && gitBashRuleEnvironment !== undefined &&
          boundShellCwd !== undefined && oneShotPermitBinding !== undefined && typeof rawShellArgs?.command === "string"
        ? resolveGitBashExecutable({ command: rawShellArgs.command, cwd: boundShellCwd, projectRoot: builtShellRule.projectRoot,
          environment: gitBashRuleEnvironment, allowedDirectories: oneShotPermitBinding.allowedDirectories,
          sessionId: req.sessionId, verifiedCommand: verifiedShellCommand })
        : undefined;
      const cardShellRule: ShellRuleApproval | undefined = floorRuleContext !== undefined && floorSessionGrant !== undefined
        ? { ...floorRuleContext, exactRule: null, sessionAllowed: true, persistentAllowed: false, floorSessionOnly: true }
        : gitBashHost && builtShellRule !== undefined && gitBashExecutable === undefined
          ? { ...builtShellRule, exactRule: null, gitBashPrefixRule: null, persistentAllowed: false,
            ...(builtShellRule.exactRule !== null ? {
              exactRuleUnavailable: typeof rawShellArgs?.command === "string" && isGitBashBuiltinCommand(rawShellArgs.command)
                ? "shell-builtin" as const : "executable-unverified" as const,
            } : {}) }
          : builtShellRule;
      // A card with no session allow of its own may allow the same command, dialect, cwd and route for this conversation.
      // Only a command past every floor is offered: one an exact rule could name, one that needs runtime evaluation, or a compound whose every part passed.
      const shellRule: ShellRuleApproval | undefined = cardShellRule !== undefined && shellConversationGrant !== undefined &&
        (builtShellRule?.exactRule != null || builtShellRule?.exactRuleUnavailable === "runtime-evaluation" ||
          builtShellRule?.exactRuleUnavailable === "compound") &&
        cardShellRule.floorSessionOnly !== true && !cardShellRule.sessionAllowed
        ? { ...cardShellRule, conversationAllowed: true } : cardShellRule;
      const projectRootBinding = shellRule?.persistentAllowed ? captureProjectRuleRootBinding(shellRule.projectCwd) : undefined;
      const shellRuleProjectRoot = projectRootBinding?.path === shellRule?.projectRoot ? projectRootBinding : undefined;
      return { workingDirectory, persistentAllowAllowed, readjudication, shellRule, shellRuleProjectRoot, gitBashExecutable };
    });
    // One approval lane per stage session: the card names the stage of the run member that asked. "Allow for this run" is offered where
    // this card's session allow is: a shell card's session rule, any other card's remembered exact allow. A scope that only ever lives
    // for its own session (a browser or terminal target) and a schedule-started run offer none.
    const runMember = runSessionOf(req.sessionId);
    const requestingAgentTitle = runMember?.agentTitle ?? childProvenance?.childTitle;
    const sessionOnlyMemory = req.approvalMemory?.kind === "key" && isSessionOnlyApprovalMemoryScope(req.approvalMemory.scope);
    const runStage = runMember === undefined ? undefined : Object.freeze({
      stageId: runMember.stageId,
      stageName: maskSensitiveData(runMember.stageName).masked.slice(0, 120),
      runAllowOffered: runMember.lane === "attended" && userOwnedSurface === undefined && hostTerminal === undefined &&
        (shellRule !== undefined ? shellRule.sessionAllowed && shellRule.floorSessionOnly !== true : persistentAllowAllowed && !sessionOnlyMemory),
    });
    // Dedicated no-confinement starts carry their evidence in the validated rows. Exact trust consent uses its own branch.
    const extensionFloor = req.kind === "extension-start" &&
      extensionStartApprovalRows(req.args)?.some((row) => row.trustedWindows === undefined) ? "sandbox-unavailable" : undefined;
    const boundReason = pendingApprovalReasonCode(req, this);
    const humanOnlyFloor = permissionFloorCode(boundReason ?? extensionFloor) !== undefined || appControlCard;
    const destinationRuleDisplay = destinationRuleDisplays.get(req);
    const destinationRuleAsk = destinationRuleDisplay?.gate === this && destinationRuleDisplay.requestId === req.id;
    const fullReq: ApprovalRequest = {
      ...request,
      ...(humanOnlyFloor ? { humanOnlyFloor: true as const } : {}),
      ...(!humanOnlyFloor && boundReason === "manual-rerun" ? { manualRerunApproval: true as const } : {}),
      ...(ruleAsk === undefined ? {} : { explicitAskRule: true as const }),
      ...(runStage === undefined ? {} : { runStage }),
      ...(readjudication === undefined ? {} : { args: JSON.parse(exactCanonicalStringify(req.args)) }),
      ...(requestingAgentTitle === undefined ? {} : { requestingAgentTitle: maskSensitiveData(requestingAgentTitle).masked.slice(0, 240) }),
      ...(remoteControllerAuthority?.kind === "own-computer" ? { requestingComputer: remoteControllerAuthority.computer } : {}),
      ...(hostTerminal?.afterExternalContent === true ? { hostTerminalAfterExternalContent: true as const } : {}),
      ...(isAveHomeConfigurationRefused(aveHome()) ? { homeFolderRefused: true as const } : {}),
      ...(userOwnedSurface === undefined ? {} : { userOwnedSurface }),
      ...(userOwnedSurface !== undefined && requestedSurfaceReviewFallback === true ? { userOwnedSurfaceReviewFallback: true as const } : {}),
      // Only the card a code belongs to is sent it. A surface card shows its own sentence for the decision that asked; a card that stopped being one here
      // (forced, a child's, not a tool card), or a review fallback the ordinary card draws, shows the host's reason and gets no surface code. Any other
      // card gets only a code the ordinary card words itself (a file reason, the analysis limit, the other-principal floor or a worded ask).
      ...(destinationRuleAsk ? { reasonCode: "destination-rule-ask" } :
        requestedReasonCode !== undefined && requestedReasonCode !== "destination-rule-ask" && (userOwnedSurface !== undefined
        ? requestedSurfaceReviewFallback !== true
        : [...APPROVAL_REASON_CODES, ...WORDED_ASK_REASON_CODES, ...HOST_CARD_REASON_CODES].some((code) => code === requestedReasonCode))
        ? { reasonCode: requestedReasonCode } : {}),
      ...(executionPlanAudit === undefined
        ? {}
        : { executionPlan: executionPlanAudit }),
      ...(boundShellCwd === undefined ? {} : { executionCwd: boundShellCwd }),
      reason: req.reason,
      ...(outputCard === undefined ? {} : { requestedOutputCard: outputCard }),
      // A sealed execution plan is the only renderer-safe authority description for canonical host shells. Its projection deliberately excludes the host capability's free-form reason, so never retain or inject the raw capability alongside it.
      ...(executionPlanAudit === undefined
        ? {
            // Substrate-aware fallback: the gate does not get to answer the isolation question itself. `resolveReviewerSandboxCapability` is the authority the executor lane already uses, and it carries the NO-LEAK INVARIANT — never report `os-sandbox` for a worker this process did not wrap. A process-global probe cannot honour that: it would claim host-shell the sandbox runtime confinement for a plugin/MCP call that runs in an unwrapped long-lived worker. `source` omitted ⇒ the substrate is unknown ⇒ no row, rather than a guessed one (fail closed; never fall back to "builtin", whose canonical-shell branch can legitimately report `os-sandbox`).
            sandboxCapability:
              displayedSandboxCapability,
          }
        : {}),
      allowedChoices:
        ruleAsk?.conversation || conversationAnswerOffered ? ["allow-once", "allow-session", "deny-once"]
          : userOwnedSurface !== undefined || hostTerminal !== undefined || forceExplicit
            ? ["allow-once", "deny-once"]
            : req.allowedChoices,
      persistentAllowAllowed,
      ...(readjudication === undefined ? {} : { readjudication }),
      exactRecordAllowed: durableApprovalRecordAllowed,
      ...(shellRule === undefined ? {} : { shellRule }),
      persistentApprovalCwd: persistentAllowAllowed ? workingDirectory?.path : undefined,
      // Only an explicit false relaxes it: a policy object that lost the field stays explicit.
      requireExplicit: userOwnedSurface !== undefined || oneShotPermitBinding !== undefined || hostTerminal !== undefined || forceExplicit || this.currentPolicy.requireExplicitApproval !== false,
    };

    // A project ask can wait for its desktop surface to open.
    const canDeliverToPhone = () => requestedOutput !== undefined && this.hasRequestedOutputPage(requestedOutput.projectRoot);
    const canDeliverRemotely = () => req.category === "tool" && (req.kind === undefined || req.kind === "tool") &&
      hostTerminal === undefined && userOwnedSurface === undefined && oneShotPermitBinding?.executionMode !== "host" &&
      this.hasRemoteToolApprovalRecipient(req.sessionId, remoteControllerAuthority);
    // A card that names no conversation but is asked during a turn of one is shown there too; the page can refuse it.
    const conversation = req.sessionId ?? currentTurnSessionId();
    const pageAnswerable = deliveryProject === undefined && requestedOutput === undefined && !appControlCard && conversation !== undefined;
    const canDeliverToPage = () => pageAnswerable && !ownerUnattended && !allowedOnlyAtComputer(req) && this.pagePresent(conversation);
    const deliveredElsewhere = () => canDeliverToPhone() || canDeliverToPage() || canDeliverRemotely();
    if (deliveryProject === undefined && this.cardSurface(fullReq) === null && !deliveredElsewhere()) {
      if (isAborted()) return denyForAbortedTurn(fullReq, executionPlanAudit);
      const headless = this.headlessDenied !== undefined;
      logPermissionEvent("approval_surface_unavailable", {
        headless,
        requestId: permissionLogId(fullReq.id, "uuid"),
        sessionId: permissionLogId(fullReq.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
        tool: permissionLogId(fullReq.toolName),
        trustOrigin: fullReq.trustOrigin,
      });
      try { this.headlessDenied?.(fullReq.id, fullReq.toolName); } catch { /* Notification cannot change a deny. */ }
      return rejectBeforeAnswer(NO_APPROVER_MESSAGE, fullReq, executionPlanAudit);
    }

    // phase: requested
    logPermissionEvent("approval_requested", {
      requestId: permissionLogId(fullReq.id, "uuid"),
      sessionId: permissionLogId(fullReq.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
      tool: permissionLogId(fullReq.toolName),
      trustOrigin: fullReq.trustOrigin,
    });

    // Above the away answer, the OS notification and the renderer send, all for one reason: none of them should happen on behalf of a turn that is already over. An away grant in particular has a finite budget, and spending a unit of it to answer a dead turn spends it on nothing.
    if (isAborted()) return denyForAbortedTurn(fullReq, executionPlanAudit);

    if (shellDirectory !== undefined) {
      const displayedArgs = maskToolCardArgs(fullReq, new Set<string>());
      const cwd = boundShellCwd ?? shellDirectory.binding.resolvedCwd;
      if ((oneShotPermitBinding !== undefined && canonicalStringify(displayedArgs) !== canonicalStringify(fullReq.args)) ||
          maskSensitiveData(cwd).masked !== cwd) {
        // Exact host consent cannot authorize bytes hidden by display masking. Preserve masking and reject before signing or parking the request.
        const reason = "Host execution cannot be approved because sensitive-data masking would hide part of the command, working directory, or justification.";
        logPermissionEvent("approval_host_display_inexact", {
          requestId: permissionLogId(fullReq.id, "uuid"),
          sessionId: permissionLogId(fullReq.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
          tool: permissionLogId(fullReq.toolName),
          trustOrigin: fullReq.trustOrigin,
        }, "warn");
        return rejectBeforeAnswer(reason, fullReq, executionPlanAudit);
      }
    }

    if (shellDirectory !== undefined) {
      if (shellDirectory.binding.cwdIdentity === undefined) throw new Error("approval: shell card is missing its working directory binding");
      if (!shellDirectory.hold()) return rejectBeforeAnswer("Shell working directory changed before the card opened", fullReq, executionPlanAudit);
    }

    // surface a system notification when an approval is about to block the user. Approval is the most user-visible gate, so the OS toast is critical; its sound is the renderer's approval-needed accessibility signal.
    // The window showing this request's toast, which need not be one the request is sent to; every exit from here on, a throw included, tells it the request settled.
    let toastSurface: SurfaceRef | null = null;
    try {
      if (deliveryProject === undefined) toastSurface = presentApproval(() => this.notificationService?.fire({
        kind: "approval",
        title: t("be_approvalGate.notificationTitle"),
        body: this.notificationBody(fullReq),
        contextRef: { approvalId: fullReq.id, sessionId: fullReq.sessionId },
        urgent: true,
      })) ?? null;
    } catch {
      // notification failure must never block approval flow
    }
    const retractToast = (): void => this.announceSettledToRenderer(fullReq.id, [toastSurface]);

    if (isAborted()) { retractToast(); return denyForAbortedTurn(fullReq, executionPlanAudit); }

    // Mint nonce + HMAC, attach to outgoing request (confused-deputy defense)
    const nonce = randomBytes(16).toString("hex");
    let expectedHmac: string;
    try {
      expectedHmac = signApprovalRequest(this.sessionKey, {
        id: fullReq.id,
        nonce,
        toolName: fullReq.toolName,
        sessionId: fullReq.sessionId,
        args: fullReq.args,
        executionCwd: fullReq.executionCwd,
      });
    } catch (error) { retractToast(); throw error; }
    const signedReq: ApprovalRequest = {
      ...fullReq,
      // Added after the preimage above rather than before it, deliberately. The signature authenticates what the renderer echoes back, and this field is outbound-only — see its declaration.
      nonce,
      hmac: expectedHmac,
    };

    const waitForHuman = (): Promise<ApprovalDecision> => new Promise((resolve, reject) => {
      // One teardown authority for every way this request can end. `settle` is what the pending entry stores, so the renderer answer, the timeout, host cancellation and the shutdown sweep each detach the abort listener without any of them having to know it exists. Otherwise a turn that asks a hundred times leaves a hundred live listeners on one signal, and `AbortSignal` is an `EventTarget`, which starts warning about exactly that at eleven.
      let detachAbortListener: (() => void) | undefined;
      let detachOwnerRelease: (() => void) | undefined;
      let checkRecipients: ReturnType<typeof setInterval> | undefined;
      let outputEntry: PendingEntry["requestedOutput"];
      let pageCard: PendingEntry["pageCard"];
      const sent: PendingEntry["sent"] = { to: null };
      const askedDuring = fullReq.sessionId === undefined ? conversation : undefined;
      const presentation = new AbortController();
      const projectDelivery: PendingEntry["projectDelivery"] = deliveryProject === undefined ? undefined : { project: deliveryProject, recipient: null };
      const settle = (decision: ApprovalDecision, refusedRecipient?: SurfaceRef): void => {
        presentation.abort();
        clearInterval(checkRecipients);
        detachAbortListener?.();
        detachAbortListener = undefined;
        detachOwnerRelease?.();
        detachOwnerRelease = undefined;
        try { onSettled?.(decision); } catch { /* An observer cannot change the settled answer. */ }
        // Every way a PARKED request ends passes through here — desk answer, remote answer, timeout, turn abort, cancel, shutdown sweep — so this is the one place an observer's card — and the renderer's — can be told the request is no longer answerable.
        if (outputEntry) {
          const by = outputEntry.resolvedBy ?? "expired";
          this.rememberResolution(fullReq.id, { by, projectRoot: outputEntry.invocation.projectRoot });
        }
        if (pageCard?.listed) this.rememberResolution(fullReq.id, { by: pageCard.resolvedBy ?? "expired", conversationId: conversation });
        if (!outputEntry || outputEntry.appControl) this.notifyPendingSettled(fullReq.id, decision);
        const refetchers = this.refetchedBy.get(fullReq.id) ?? [];
        this.refetchedBy.delete(fullReq.id);
        // Finalization is independent of optional delivery to a new owner.
        // Ownership contract errors still propagate on reads and answers.
        resolve(decision);
        this.notifyConversationInputHoldChanged();
        const recipients = [projectDelivery?.recipient ?? sent.to, ...refetchers, toastSurface];
        const resolution = outputEntry && !outputEntry.appControl ? outputEntry.resolvedBy ?? "expired" : undefined;
        this.announceSettledToRenderer(fullReq.id, recipients.filter(recipient => recipient !== refusedRecipient), resolution);
        if (refusedRecipient && recipients.includes(refusedRecipient)) {
          this.announceSettlementOnRecovery(refusedRecipient, fullReq.id, resolution);
        }
        if (projectDelivery) return;
        try {
          const currentOwner = this.cardSurface(fullReq);
          if (currentOwner && currentOwner !== refusedRecipient && !recipients.includes(currentOwner) &&
              (decision.reasonCode !== "approval-recipient-unresponsive" || !isApprovalRendererUnresponsive(currentOwner))) {
            this.announceSettledToRenderer(fullReq.id, [currentOwner]);
          }
        } catch {
          logPermissionEvent("approval_notification_owner_failed", {
            requestId: permissionLogId(fullReq.id, "uuid"),
            sessionId: permissionLogId(fullReq.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
            tool: permissionLogId(fullReq.toolName),
            trustOrigin: fullReq.trustOrigin,
          }, "warn");
        }
      };
      // One setting for every card, a command-line run's too (owner decision 2027-01-02).
      const cardMs = this.timeoutMs ?? unansweredCardCloseMs();
      // 0 is a card without an end of its own; a question of a command still ends with the time that command may wait, which
      // has no end either when the person's setting is that cards never close (the command's clock took that setting when it started).
      const leftMs = Math.ceil(approvalWaitLeftMs(toolApprovalWait));
      const waitMs = leftMs === Infinity ? cardMs : Math.max(1, Math.min(cardMs || Infinity, leftMs));
      // A card that never closes has no timer and no deadline.
      const deadline = waitMs <= 0 ? Number.POSITIVE_INFINITY : Date.now() + waitMs;
      outputEntry = requestedOutput !== undefined ? { invocation: requestedOutput, deadline }
        : appControlCard ? { invocation: { canExecute: () => _callerAbortSignal?.aborted !== true, recordWinner: () => {} }, deadline, appControl: true }
        : undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expire = (): void => {
        const remaining = deadline - Date.now();
        if (remaining > 0) {
          timer = setTimeout(expire, Math.min(remaining, 2_147_483_647));
          const entry = this.pending.get(fullReq.id);
          if (entry) entry.timer = timer;
          return;
        }
        this.pending.delete(fullReq.id);
        // Timeout denies once without persisting authority.
        logPermissionEvent("approval_timeout", {
          requestId: permissionLogId(fullReq.id, "uuid"),
          sessionId: permissionLogId(fullReq.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
          tool: permissionLogId(fullReq.toolName),
          trustOrigin: fullReq.trustOrigin,
        });
        const timeoutDecision: ApprovalDecision = {
          requestId: fullReq.id,
          choice: "deny-once",
          ...(ownerUnattended ? { rememberPattern: NO_APPROVER_MESSAGE } : {}),
        };
        hostTimeoutDecisions.add(timeoutDecision);
        settle(timeoutDecision);
      };
      if (waitMs > 0) timer = setTimeout(expire, Math.min(waitMs, 2_147_483_647));

      if (abortSignal !== undefined) {
        const onAbort = (): void => {
          // Drop the entry before resolving, so a renderer answer that crossed the abort in flight arrives as a harmless unknown-request replay instead of an answer to a turn that no longer exists.
          if (!this.pending.delete(fullReq.id)) return;
          clearTimeout(timer);
          settle(denyForAbortedTurn(fullReq, executionPlanAudit));
        };
        detachAbortListener = () =>
          abortSignal.removeEventListener("abort", onAbort);
        abortSignal.addEventListener("abort", onAbort, { once: true });
      }

      const extensionRows = fullReq.kind === "extension-start" ? extensionStartApprovalRows(fullReq.args) ?? [] : undefined;
      const trustedWindowsStartIds = new Set(extensionRows?.filter(row => row.trustedWindows !== undefined).map(row => row.id));
      this.pending.set(fullReq.id, {
        ...(askedDuring === undefined ? {} : { askedDuring }),
        sent,
        ...(outputEntry === undefined ? {} : { requestedOutput: outputEntry }),
        ...(ruleAsk === undefined ? {} : { explicitAskRule: true as const }),
        ...(defersAllowSaves ? { defersAllowSaves: true as const } : {}),
        ...(projectDelivery === undefined ? {} : { projectDelivery }),
        ...(fullReq.browserSite === undefined ? {} : { browserSite: fullReq.browserSite }),
        ...(fullReq.scheduleFiles === undefined ? {} : { scheduleFiles: true as const }),
        ...(userOwnedSurface === undefined ? {} : { userOwnedSurface }),
        ...(userOwnedSurface !== undefined && requestedSurfaceReviewFallback === true ? { userOwnedSurfaceReviewFallback: true as const } : {}),
        resolve: settle,
        reject,
        timer,
        trustOrigin: fullReq.trustOrigin ?? "unknown",
        sessionId: fullReq.sessionId,
        // Carried from the request, not re-derived: the pending entry outlives the request object and is the only copy the decided/timeout/cancelled rows can read.
        remoteControllerOrigin,
        remoteControllerAuthority,
        turnSignal,
        presentationSignal: presentation.signal,
        toolName: fullReq.toolName,
        args: fullReq.args,
        category: fullReq.category,
        kind: fullReq.kind,
        allowedChoices: fullReq.allowedChoices,
        toolCategory: fullReq.toolCategory,
        verdictAtApproval,
        ...(readjudication === undefined ? {} : { readjudication }),
        source: fullReq.source,
        sourcePluginId: fullReq.sourcePluginId,
        approvalScope: fullReq.approvalScope,
        ...(fullReq.outOfAllowedDir === undefined
          ? {}
          : {
              outOfAllowedDir: {
                candidatePath: fullReq.outOfAllowedDir.candidatePath,
                suggestedParent: fullReq.outOfAllowedDir.suggestedParent,
              },
            }),
        ...(extensionRows === undefined ? {} : { extensionStartIds: extensionRows.map(row => row.id) }),
        ...(trustedWindowsStartIds.size === 0 ? {} : { trustedWindowsStartIds }),
        ...(fullReq.egressHost === undefined
          ? {}
          : {
              egressScopes: [...fullReq.egressHost.scopes],
              egressRule: {
                host: fullReq.egressHost.host,
                port: fullReq.egressHost.port,
                network: fullReq.egressHost.network,
                rule: fullReq.egressHost.rule,
                ...(fullReq.egressHost.projectCwd === undefined ? {} : { projectCwd: fullReq.egressHost.projectCwd }),
              },
            }),
        approvalCacheKey: fullReq.approvalCacheKey,
        approvalMemory: fullReq.approvalMemory,
        durableApprovalRecordAllowed,
        persistentAllowAllowed,
        runStage,
        shellRule,
        ...(shellRuleProjectRoot === undefined ? {} : { shellRuleProjectRoot }),
        ...(gitBashExecutable === undefined ? {} : { gitBashExecutable }),
        ...(floorSessionGrant !== undefined && shellRule?.sessionAllowed === true ? { floorSessionGrant } : {}),
        ...(shellConversationGrant !== undefined && shellRule?.conversationAllowed === true ? { shellConversationGrant } : {}),
        ...(answerSessionId === undefined ? {} : { answerSessionId }),
        verifiedShellCommand,
        hostShellExecutionPlan: gitBashPlan ?? hostShellExecutionPlan,
        ...(invocationToolUseId === undefined ? {} : { invocationToolUseId }),
        projectCwd: workingDirectory?.path,
        workingDirectoryIdentity: workingDirectory?.identity,
        shellWorkingDirectory: shellDirectory?.binding.cwdIdentity === undefined ? undefined : {
          path: shellDirectory.binding.resolvedCwd,
          identity: shellDirectory.binding.cwdIdentity,
        },
        riskCeilingAtApproval,
        ...(executionPlanAudit === undefined
          ? {}
          : { executionPlan: executionPlanAudit }),
        ...(oneShotPermitBinding !== undefined
          ? { hostShellExecutionPermitBinding: oneShotPermitBinding }
          : {}),
        ...(hostTerminal === undefined ? {} : { hostTerminal }),
        nonce,
        expectedHmac,
      });

      // Announce the parked request to host-internal observers. Positioned after `pending.set` so an observer's answer through `resolve` finds the entry, and below every host-only short circuit above (which all returned before a pending entry existed).
      // Desktop-only requests are never announced to host-internal observers (Telegram and other remote surfaces answer through them).
      if (trustedWindowsStartIds.size === 0 && requestedOutput === undefined && userOwnedSurface === undefined && oneShotPermitBinding?.executionMode !== "host" && !gitBashHost && hostTerminal === undefined) this.notifyPendingParked({
        requestId: fullReq.id,
        toolName: fullReq.toolName,
        ...(req.invocationToolUseId === undefined ? {} : { toolUseId: req.invocationToolUseId }),
        ...(fullReq.source === undefined ? {} : { source: fullReq.source }),
        category: fullReq.category,
        ...(fullReq.kind === undefined ? {} : { kind: fullReq.kind }),
        ...(extensionRows === undefined ? {} : { extensionStartRows: extensionRows.map(row => row.id) }),
        ...(fullReq.allowedChoices === undefined
          ? {}
          : { allowedChoices: fullReq.allowedChoices }),
        ...(fullReq.sessionId === undefined
          ? {}
          : { sessionId: fullReq.sessionId }),
        nonce,
        hmac: expectedHmac,
      });

      // Send the request to the renderer (main→renderer one-way). Mask sensitive args for display; the original args stay inside the executor and are still used for tool execution. Attach nonce+hmac to the masked payload for confused-deputy defense.
      const dlpHits = new Set<string>();
      // Sealing is total by construction (the closing constructor throws rather than emitting an unparseable display), so this throw path should be unreachable — but an unreachable throw that would strand the pending entry until timeout is still a liveness hole. Mirror the send-failure branch below: clear pending, audit, deny once.
      let maskedSignedReq: ApprovalRequest;
      try {
        maskedSignedReq = {
              ...signedReq,
              args: fullReq.kind === "extension-start"
                ? maskExtensionStartArgsForDisplay(fullReq.args, dlpHits)
                : maskToolCardArgs(fullReq, dlpHits),
              ...(signedReq.approvalPurpose
                ? {
                    approvalPurpose: maskApprovalPurposeForDisplay(
                      signedReq.approvalPurpose,
                      dlpHits,
                    ),
                  }
                : {}),
            };
      } catch {
        if (!this.pending.delete(fullReq.id)) return;
        clearTimeout(timer);
        logPermissionEvent("approval_seal_failed", {
          requestId: permissionLogId(fullReq.id, "uuid"),
          sessionId: permissionLogId(fullReq.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
          tool: permissionLogId(fullReq.toolName),
          trustOrigin: fullReq.trustOrigin,
        }, "warn");
        settle(rejectBeforeAnswer(undefined, fullReq, executionPlanAudit));
        return;
      }
      if (dlpHits.size > 0) {
        logPermissionEvent("approval_args_dlp_masked", {
          requestId: permissionLogId(fullReq.id, "uuid"),
          sessionId: permissionLogId(fullReq.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
          tool: permissionLogId(fullReq.toolName),
          trustOrigin: fullReq.trustOrigin,
        });
      }
      // Keep what the renderer is about to receive, so a renderer that loads after this send can be handed the same card (see listPendingRendererRequests).
      const parked = this.pending.get(fullReq.id);
      if (parked === undefined) return;
      parked.rendererRequest = maskedSignedReq;
      if (parked.requestedOutput?.appControl) {
        parked.requestedOutput.content = Object.freeze({
          kind: "app-control", toolName: maskedSignedReq.toolName, reason: maskedSignedReq.reason ?? "", argsText: formatApprovalArgs(maskedSignedReq.args),
        });
      }
      if (pageAnswerable) parked.pageCard = pageCard = pageApprovalCard(maskedSignedReq, t);
      this.notifyConversationInputHoldChanged();
      const denySendFailure = (error: unknown, surfaceUnavailable: boolean): void => {
        if (this.settleUnattendedPresentationFailure(fullReq.id, parked, error)) return;
        if (this.pending.get(fullReq.id) !== parked || !this.pending.delete(fullReq.id)) return;
        clearTimeout(timer);
        logPermissionEvent("approval_send_failed", {
          requestId: permissionLogId(fullReq.id, "uuid"),
          sessionId: permissionLogId(fullReq.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
          tool: permissionLogId(fullReq.toolName),
          trustOrigin: fullReq.trustOrigin,
        }, "warn");
        settle(rejectBeforeAnswer(surfaceUnavailable ? NO_APPROVER_MESSAGE : undefined, fullReq, executionPlanAudit));
      };
      // No window has the card. One that only a page could answer ends with that page.
      const waitsElsewhere = (): boolean => {
        if (!deliveredElsewhere()) return false;
        if (canDeliverToPage() && checkRecipients === undefined) {
          checkRecipients = setInterval(() => {
            if (!deliveredElsewhere() && this.liveSurfaceFor(fullReq.sessionId) === null) denySendFailure(new Error("no approval surface"), true);
          }, 1_000);
          checkRecipients.unref();
        }
        return true;
      };
      if (requestedOutput) {
        const check = () => {
          const desktop = deliveryProject ? this.projectRecipient(deliveryProject) : this.liveSurfaceFor(fullReq.sessionId);
          if (!requestedOutput.canExecute() || (!desktop && !canDeliverToPhone())) {
            this.cancelPendingRequest(fullReq.id, fullReq.sessionId);
          }
        };
        checkRecipients = setInterval(check, 1_000);
        checkRecipients.unref();
        if (!requestedOutput.canExecute()) { this.cancelPendingRequest(fullReq.id, fullReq.sessionId); return; }
      }
      const observeRelease = this.resolveSurface?.observeOwnerReleased ?? observeApprovalOwnerRelease;
      if (projectDelivery) {
        detachOwnerRelease = observeRelease(owner => {
          if (sameSurface(projectDelivery.recipient, owner)) this.reconcileWorkBoardProjectApprovals();
        });
        const recipient = this.projectRecipient(projectDelivery.project);
        if (recipient) this.sendProjectRequest(parked, recipient, false);
        return;
      }
      let surfaceUnavailable = false;
      try {
        // Resolve the live owner again before sending; a conversation may have moved.
        // What an extension asks for during a turn names no conversation; it goes to the paired computer that shows the turn's.
        const during = askedDuring !== undefined && fullReq.source === "mcp" && fullReq.kind === "agent-action" ? this.liveSurfaceFor(askedDuring) : null;
        const surface = isRemoteSurface(during) ? during : this.cardSurface(fullReq);
        if (!surface) {
          if (waitsElsewhere()) return;
          surfaceUnavailable = true;
          throw new Error("no approval surface");
        }
        if (this.lifetime.signal.aborted || !this.pending.has(fullReq.id)) return;
        if (this.refuseUnresponsiveDelivery(fullReq.id, parked, surface)) return;
        if (fullReq.sessionId === undefined || !sameSurface(surface, this.liveSurfaceFor(fullReq.sessionId))) {
          const handoff = (previous: SurfaceRef): void => {
            if (this.pending.get(fullReq.id) !== parked || !sameSurface(parked.unattributedOwner, previous)) return;
            try {
              const next = this.liveSurfaceFor(undefined);
              if (!next || sameSurface(next, previous)) throw new Error("no successor approval surface");
              if (this.refuseUnresponsiveDelivery(fullReq.id, parked, next)) return;
              parked.unattributedOwner = next;
              this.announceSettledToRenderer(fullReq.id, [previous]);
              sent.to = next;
              void this.present(next, maskedSignedReq, presentation.signal)
                .catch(error => denySendFailure(error, true));
            } catch (error) { denySendFailure(error, true); }
          };
          parked.unattributedOwner = surface;
          detachOwnerRelease = observeRelease(handoff);
        }
        sent.to = surface;
        void this.present(surface, maskedSignedReq, presentation.signal)
          .catch(error => { if (!waitsElsewhere()) denySendFailure(error, true); });
      } catch (sendErr) {
        if (!waitsElsewhere()) denySendFailure(sendErr, surfaceUnavailable);
      }
    });
    // The wait wrapper can throw before running the callback (a budget that cannot pause), so the catch sits outside it.
    return (toolApprovalWait ?? withToolApprovalWait)(() => {
      if (isAborted()) {
        retractToast();
        return Promise.resolve(denyForAbortedTurn(fullReq, executionPlanAudit));
      }
      return waitForHuman();
    }).catch((error: unknown) => { retractToast(); throw error; });
  }

  capturePendingRequestAuthority(requestId: string): {
    controller: ApprovalPersistenceGuard;
    isWorkingDirectoryCurrent(): boolean;
  } | null {
    const entry = this.pending.get(requestId);
    if (!entry) return null;
    const { hostTerminal, shellWorkingDirectory } = entry;
    return {
      controller: {
        refresh: () => refreshRemoteControllerBoundToSession(entry.remoteControllerAuthority, entry.sessionId),
        isCurrent: () => this.pending.get(requestId) === entry &&
          isIssuedConversationShellRouteCurrent(entry.hostShellExecutionPlan) &&
          isRemoteControllerBoundToSession(entry.remoteControllerAuthority, entry.sessionId),
      },
      isWorkingDirectoryCurrent: () => judgeOrRefuse(() => {
        if (hostTerminal !== undefined) {
          const identity = captureShellWorkingDirectoryIdentity(hostTerminal.physicalCwd);
          return identity !== undefined && foldCanonicalPathSeparators(identity.realpath) === hostTerminal.physicalCwd &&
            identity.dev.toString() === hostTerminal.cwdDevice && identity.ino.toString() === hostTerminal.cwdInode;
        }
        return shellWorkingDirectory === undefined ||
          matchesShellWorkingDirectoryIdentity(shellWorkingDirectory.path, shellWorkingDirectory.identity);
      }),
    };
  }

  resolveWithFreshIdentity(...args: OutputAnswer): Promise<OutputAnswerResult>;
  resolveWithFreshIdentity(...args: SignedAnswer): Promise<ApprovalDecision | null>;
  async resolveWithFreshIdentity(...args: OutputAnswer | SignedAnswer): Promise<OutputAnswerResult | ApprovalDecision | null> {
    if (isOutputAnswer(args)) return this.answerRequestedOutputCard(...args);
    const [requestId, decision, answerer, signal] = args;
    const entry = this.pending.get(requestId);
    if (!entry) return null;
    if (typeof answerer !== "string" && (answerer.frame !== "main" || !this.canAccessRendererRequest(requestId, answerer.surface, "desk"))) return null;
    const identityCurrent = await refreshRemoteControllerBoundToSession(entry.remoteControllerAuthority, entry.sessionId);
    if (signal?.aborted || this.pending.get(requestId) !== entry) return null;
    if (!identityCurrent) return this.refuseRevokedController(requestId, entry);
    return typeof answerer === "string"
      ? this.resolveDecision(requestId, decision, answerer, false, undefined, true)
      : this.resolveDecision(requestId, decision, isRemoteSurface(answerer.surface) ? "paired-computer" : "desk", true, answerer.surface, true);
  }

  private refuseRevokedController(requestId: string, entry: PendingEntry): ApprovalDecision {
    clearTimeout(entry.timer);
    this.pending.delete(requestId);
    const rejected = hostControllerRevokedDecision(requestId);
    entry.resolve(rejected);
    return rejected;
  }

  // Resolve responses from non-native host surfaces. Ignores unknown pending entries, making duplicate responses safe. `answeredBy` is host-derived AT THE CALL SITE, never read from the decision payload: the renderer's IPC route and the plugin host-API route use separate entry points; the paired chat-platform card handler is the one caller that passes `"platform-bridge"`. Every answerer passes the same integrity and allowed-choice checks below — there is deliberately no second integrity or choice-validation implementation.
  resolve(
    requestId: string,
    decision: ApprovalDecision,
    answeredBy: ApprovalAnswerer = "desk",
  ): ApprovalDecision | null {
    return this.resolveDecision(requestId, decision, answeredBy, false);
  }

  // The IPC handler validates the exact app main frame; the gate validates its live ownership before any answer can acquire native consent provenance.
  resolveFromDesktopRenderer(
    requestId: string,
    decision: ApprovalDecision,
    responder: SurfaceRef,
  ): ApprovalDecision | null {
    return this.resolveDecision(requestId, decision, "desk", true, responder);
  }

  // Remembered rule writes for project-delivered cards require the current project recipient.
  mayRecordFrom(requestId: string, contents: SurfaceRef | undefined): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    return entry.projectDelivery === undefined || this.isRendererOwner(entry, contents);
  }

  // Conversation cards follow their live registration. Project cards follow project delivery, and unattributed cards retain their bound recipient.
  private isRendererOwner(entry: PendingEntry, contents: SurfaceRef | undefined): boolean {
    if (!isSurfaceAttached(contents)) return false;
    const page = this.pageAnswers.get(contents.surfaceId);
    if (page) return entry.pageCard !== undefined && this.pageShows(page, conversationOf(entry));
    if (entry.projectDelivery) return this.ownsProjectDelivery(entry.projectDelivery, contents);
    return sameSurface(entry.unattributedOwner ?? this.cardSurface(entry), contents);
  }

  // Request-bound renderer operations (answers, remembered choices and scope
  // proposals) share the same live owner check. Never infer ownership from a
  // nonce or a renderer-supplied conversation id.
  canAccessRendererRequest(
    requestId: string,
    contents: SurfaceRef | undefined,
    _answeredBy: ApprovalAnswerer,
  ): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    if (this.isRendererOwner(entry, contents)) return true;
    const reason = "surface-owner-required";
    logPermissionEvent("approval_response_rejected", {
      requestId: permissionLogId(requestId, "uuid"),
      sessionId: permissionLogId(entry.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
      reasonCode: permissionLogId(reason),
    });
    return false;
  }

  // Send the desk its extension-start card again with the rows another surface answered. Same id, same signed contents: the
  // window that holds the card replaces it in place. A window that loads later gets this copy too (`listPendingRendererRequests`).
  private showExtensionStartRowsAnswered(requestId: string, entry: PendingEntry, answered: ReadonlyMap<string, ExtensionStartChoice>): ApprovalDecision | undefined {
    if (entry.rendererRequest === undefined) return;
    entry.rendererRequest = { ...entry.rendererRequest, extensionStartAnswered: Object.fromEntries(answered) };
    try {
      const delivery = entry.projectDelivery;
      const surface = delivery ? delivery.recipient : entry.unattributedOwner ?? this.cardSurface(entry);
      if (delivery && (!surface || !this.ownsProjectDelivery(delivery, surface))) return;
      if (isSurfaceAttached(surface)) {
        void this.present(surface, entry.rendererRequest, entry.presentationSignal)
          .catch(error => { this.settleUnattendedPresentationFailure(requestId, entry, error); });
      }
    } catch (error) {
      // If the window went away, the next owner receives the card with the answers.
      return this.settleUnattendedPresentationFailure(requestId, entry, error);
    }
  }

  private resolveDecision(
    requestId: string,
    decision: ApprovalDecision,
    answeredBy: ApprovalAnswerer,
    nativeRenderer: boolean,
    responder?: SurfaceRef,
    identityRefreshed = false,
    outputAnswer?: WorkDecisionAuthority,
  ): ApprovalDecision | null {
    const entry = this.pending.get(requestId);
    if (!entry) return null;
    const output = entry.requestedOutput;
    if (output ? (!output.appControl && !nativeRenderer && outputAnswer === undefined) || !output.invocation.canExecute() || Date.now() >= output.deadline
      || (decision.choice !== "allow-once" && decision.choice !== "deny-once") || (!output.appControl && !verifyApprovalIntegrity(entry, decision))
      : outputAnswer !== undefined) return null;
    if (nativeRenderer && !this.canAccessRendererRequest(requestId, responder, answeredBy)) {
      // Reject before integrity checks: a foreign response cannot settle or
      // damage the owner's pending request, even with valid signed contents.
      return null;
    }
    const connection = this.connectionHolding(requestId, responder);
    // The card there does not offer it; the request stays open for the person.
    if (connection !== undefined && decision.choice === "allow-always") return null;
    // Tailnet answers need a fresh owner-identity probe; a synchronous answer path for them is a host contract violation, not a revoked controller.
    if (entry.remoteControllerAuthority?.kind === "tailnet-controller" && !identityRefreshed) throw new ApprovalFreshIdentityRequiredError(requestId);
    if (!isRemoteControllerBoundToSession(entry.remoteControllerAuthority, entry.sessionId)) {
      return this.refuseRevokedController(requestId, entry);
    }
    if ((entry.browserSite !== undefined || entry.userOwnedSurface !== undefined || entry.hostShellExecutionPermitBinding?.executionMode === "host" || isGitBashHostPlan(entry.hostShellExecutionPermitBinding?.plan) || entry.hostTerminal !== undefined) && !nativeRenderer) {
      // Signed card contents authenticate a request, not the answering surface. Reject plugin/platform answers while keeping the desktop request pending.
      logPermissionEvent("approval_native_desktop_required", {
        requestId: permissionLogId(requestId, "uuid"),
        sessionId: permissionLogId(entry.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
      });
      return null;
    }

    // Confused-deputy defense — verify nonce + HMAC BEFORE honoring the decision. A mismatch indicates either a malicious/compromised renderer, a replay of a stale decision, or a cross-request mix-up. Force deny-once and audit the failure.
    if (!verifyApprovalIntegrity(entry, decision)) {
      clearTimeout(entry.timer);
      this.pending.delete(requestId);
      logPermissionEvent("approval_nonce_mismatch", {
        requestId: permissionLogId(requestId, "uuid"),
        sessionId: permissionLogId(entry.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
        choice: approvalLogChoice(decision.choice),
      }, "warn");
      const forcedDecision: ApprovalDecision = {
        requestId,
        choice: "deny-once",
        rememberPattern: "approval integrity check failed",
      };
      hostRejectedApprovalDecisions.add(forcedDecision);
      entry.resolve(forcedDecision);
      return forcedDecision;
    }

    if ((decision.browserSiteChoice !== undefined && (entry.browserSite === undefined || decision.choice !== "allow-once" || !isBrowserSiteChoice(decision.browserSiteChoice))) ||
      (entry.browserSite !== undefined && decision.choice === "allow-once" && !isBrowserSiteChoice(decision.browserSiteChoice))) {
      clearTimeout(entry.timer);
      this.pending.delete(requestId);
      const rejected = markHostApprovalRejectedDecision({ requestId, choice: "deny-once" });
      entry.resolve(rejected);
      return rejected;
    }
    if (decision.scheduleFilesOn !== undefined && (entry.scheduleFiles === undefined || !decision.choice.startsWith("allow") || typeof decision.scheduleFilesOn !== "boolean")) {
      clearTimeout(entry.timer);
      this.pending.delete(requestId);
      const rejected = markHostApprovalRejectedDecision({ requestId, choice: "deny-once" });
      entry.resolve(rejected);
      return rejected;
    }
    if ((decision.userOwnedSurfaceChoice !== undefined &&
      (entry.userOwnedSurface === undefined || entry.userOwnedSurfaceReviewFallback === true || decision.choice !== "allow-once" || !isUserOwnedSurfaceChoice(decision.userOwnedSurfaceChoice))) ||
      (entry.userOwnedSurface !== undefined && entry.userOwnedSurfaceReviewFallback !== true && decision.choice === "allow-once" && !isUserOwnedSurfaceChoice(decision.userOwnedSurfaceChoice))) {
      clearTimeout(entry.timer);
      this.pending.delete(requestId);
      const rejected = markHostApprovalRejectedDecision({ requestId, choice: "deny-once", rememberPattern: "Invalid user-owned surface choice" });
      entry.resolve(rejected);
      return rejected;
    }
    if (
      entry.allowedChoices &&
      !entry.allowedChoices.includes(decision.choice)
    ) {
      clearTimeout(entry.timer);
      this.pending.delete(requestId);
      logPermissionEvent("approval_choice_not_allowed", {
        requestId: permissionLogId(requestId, "uuid"),
        sessionId: permissionLogId(entry.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
        choice: approvalLogChoice(decision.choice),
      });
      const forcedDecision: ApprovalDecision = {
        requestId,
        choice: "deny-once",
        rememberPattern: "approval choice not allowed",
      };
      hostRejectedApprovalDecisions.add(forcedDecision);
      entry.resolve(forcedDecision);
      return forcedDecision;
    }
    // An egress-host allow names how long it lasts. Only the desktop window may answer one (a grant can outlive the conversation), and the scope must be one the card offered: anything else is a deny, never a guess.
    if (entry.kind === "egress-host" && !nativeRenderer) {
      // A grant can outlive the conversation, so only the desktop window may answer an egress ask, allow or deny: the person at the desktop is the one asked. Any other surface's answer is ignored and the request stays pending for the desktop, as for a host-shell execution permit.
      logPermissionEvent("approval_native_desktop_required", {
        requestId: permissionLogId(requestId, "uuid"),
        sessionId: permissionLogId(entry.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
      });
      return null;
    }
    if (entry.kind === "egress-host" && decision.choice !== "deny-once") {
      const offered = entry.egressScopes ?? [];
      const problem = decision.choice !== "allow-once" && !(entry.explicitAskRule && decision.choice === "allow-session")
          ? "egress approval choice must be allow-once with a scope"
          : decision.egressScope === undefined || !offered.includes(decision.egressScope)
            ? "egress approval scope not offered"
            : undefined;
      if (problem !== undefined) {
        clearTimeout(entry.timer);
        this.pending.delete(requestId);
        logPermissionEvent("approval_egress_scope_rejected", {
          requestId: permissionLogId(requestId, "uuid"),
          sessionId: permissionLogId(entry.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
          choice: approvalLogChoice(decision.choice),
        });
        const forcedDecision: ApprovalDecision = { requestId, choice: "deny-once", rememberPattern: problem };
        hostRejectedApprovalDecisions.add(forcedDecision);
        entry.resolve(forcedDecision);
        return forcedDecision;
      }
    }
    // One start's answer from a surface that shows one start at a time. An answer that is not for an open row of this card is
    // refused on its own: the card and the rows already answered stay as they are.
    if (entry.trustedWindowsStartIds !== undefined && (!nativeRenderer || decision.extensionStartRow !== undefined
      || (decision.choice === "allow-once" && decision.extensionStartChoices === undefined))) return null;
    if (entry.kind === "extension-start" && decision.extensionStartRow !== undefined) {
      const offered = entry.extensionStartIds ?? [];
      const answered = entry.extensionStartRowAnswers ?? new Map<string, ExtensionStartChoice>();
      const row = decision.extensionStartRow;
      const refusal = typeof row !== "string" || !offered.includes(row) ? "row-not-offered"
        : answered.has(row) ? "row-already-answered"
          : decision.extensionStartChoices !== undefined ? "row-with-card-answers" : undefined;
      if (refusal !== undefined) {
        logPermissionEvent("approval_extension_start_row_rejected", {
          requestId: permissionLogId(requestId, "uuid"),
          sessionId: permissionLogId(entry.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
        });
        return null;
      }
      answered.set(row, decision.choice === "allow-once" ? "yes" : "no");
      entry.extensionStartRowAnswers = answered;
      logPermissionEvent("approval_extension_start_row", {
        requestId: permissionLogId(requestId, "uuid"),
        sessionId: permissionLogId(entry.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
        choice: approvalLogChoice(decision.choice),
      });
      // Still waiting on other rows: this row is answered, the card is not. The desk card is sent again so it shows the row answered.
      if (answered.size < offered.length) {
        const refusal = this.showExtensionStartRowsAnswered(requestId, entry, answered);
        if (refusal !== undefined) return refusal;
        const rowAnswer = Object.freeze({ requestId, choice: decision.choice, extensionStartRow: row });
        if (Object.hasOwn(APPROVAL_ANSWERER_TRUST_ORIGINS, answeredBy)) mintAnsweredProvenance(rowAnswer, answeredBy, entry.toolName, entry.invocationToolUseId);
        return rowAnswer;
      }
      // Every row has its answer: the card settles with them, through the same checks as an answer for the whole card.
      entry.extensionStartRowAnswers = undefined;
      const choices = Object.fromEntries(answered);
      return this.resolveDecision(requestId, {
        requestId, choice: Object.values(choices).includes("yes") ? "allow-once" : "deny-once", extensionStartChoices: choices,
        ...(decision.nonce === undefined ? {} : { nonce: decision.nonce }), ...(decision.hmac === undefined ? {} : { hmac: decision.hmac }),
      }, answeredBy, nativeRenderer, responder, identityRefreshed);
    }
    // Each start on an extension-start card has its own answer. A yes is never inferred for a start the answer does not name.
    if (entry.kind === "extension-start" || decision.extensionStartChoices !== undefined) {
      const problem = entry.kind === "extension-start"
        ? extensionStartAnswerProblem(entry.extensionStartIds ?? [], decision, nativeRenderer, entry.extensionStartRowAnswers?.size ?? 0, entry.trustedWindowsStartIds)
        : "extension start answers on another request";
      if (problem === "desktop-only") {
        logPermissionEvent("approval_native_desktop_required", {
          requestId: permissionLogId(requestId, "uuid"),
          sessionId: permissionLogId(entry.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
        });
        return null;
      }
      if (problem !== undefined) {
        clearTimeout(entry.timer);
        this.pending.delete(requestId);
        logPermissionEvent("approval_extension_start_answers_rejected", {
          requestId: permissionLogId(requestId, "uuid"),
          sessionId: permissionLogId(entry.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
          choice: approvalLogChoice(decision.choice),
        });
        const forcedDecision: ApprovalDecision = { requestId, choice: "deny-once", rememberPattern: problem };
        hostRejectedApprovalDecisions.add(forcedDecision);
        entry.resolve(forcedDecision);
        return forcedDecision;
      }
    }
    // An answer for the whole card arrives after some rows were answered one at a time: those rows keep their first answer, and
    // this answer decides only the rest. A dismissed card is a no for the rest.
    if (entry.kind === "extension-start" && entry.extensionStartRowAnswers !== undefined && entry.extensionStartRowAnswers.size > 0) {
      const first = entry.extensionStartRowAnswers;
      const offered = entry.extensionStartIds ?? [];
      const late = decision.extensionStartChoices;
      const choices: Record<string, ExtensionStartChoice> = {};
      for (const id of offered) {
        const earlier = first.get(id);
        const later: ExtensionStartChoice = late !== undefined && Object.hasOwn(late, id) && late[id] === "yes" ? "yes" : "no";
        choices[id] = earlier ?? later;
        if (earlier !== undefined && late !== undefined && earlier !== later) {
          logPermissionEvent("approval_extension_start_row_late", {
            requestId: permissionLogId(requestId, "uuid"),
            sessionId: permissionLogId(entry.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
          });
        }
      }
      entry.extensionStartRowAnswers = undefined;
      return this.resolveDecision(requestId, {
        requestId, choice: Object.values(choices).includes("yes") ? "allow-once" : "deny-once", extensionStartChoices: choices,
        ...(decision.nonce === undefined ? {} : { nonce: decision.nonce }), ...(decision.hmac === undefined ? {} : { hmac: decision.hmac }),
      }, answeredBy, nativeRenderer, responder, identityRefreshed);
    }
    // User-owned surface choices carry only their authenticated selection, never auxiliary renderer content.
    // Every accepted answer is a fresh frozen object: consumers read the settled choice, never the caller's mutable response.
    const resolvedDecision: ApprovalDecision = Object.freeze(
      entry.userOwnedSurface !== undefined || output !== undefined
        ? {
            requestId,
            choice: decision.choice,
            nonce: decision.nonce,
            hmac: decision.hmac,
            ...(entry.userOwnedSurface !== undefined && decision.choice === "allow-once" ? { userOwnedSurfaceChoice: decision.userOwnedSurfaceChoice } : {}),
          }
        : { ...decision, requestId });
    clearTimeout(entry.timer);
    this.pending.delete(requestId);
    if (output) {
      output.resolvedBy = outputAnswer ? "tailnet-surface" : "desk";
      if (resolvedDecision.choice === "allow-once") {
        const desktopCurrent = () => this.isRendererOwner(entry, responder);
        output.invocation.recordWinner(outputAnswer ?? { isCurrent: desktopCurrent, refreshCurrent: async () => desktopCurrent() });
      }
    }
    if (entry.pageCard) entry.pageCard.resolvedBy = answeredBy === "tailnet-surface" || answeredBy === "platform-bridge" ? "tailnet-surface" : "desk";
    if (connection !== undefined) bindAnswerConnection(resolvedDecision, connection);
    if (nativeRenderer && entry.userOwnedSurface !== undefined && entry.sessionId !== undefined && resolvedDecision.choice === "allow-once" && isUserOwnedSurfaceChoice(resolvedDecision.userOwnedSurfaceChoice)) {
      this.approvedSurfaceChoices.set(resolvedDecision, { sessionId: entry.sessionId, surface: entry.userOwnedSurface, choice: resolvedDecision.userOwnedSurfaceChoice });
    }
    if (nativeRenderer && entry.browserSite !== undefined && entry.sessionId !== undefined && resolvedDecision.choice === "allow-once" && isBrowserSiteChoice(resolvedDecision.browserSiteChoice)) {
      this.approvedBrowserSites.set(resolvedDecision, { sessionId: entry.sessionId, origin: entry.browserSite, choice: resolvedDecision.browserSiteChoice });
    }
    if (nativeRenderer && entry.scheduleFiles && resolvedDecision.scheduleFilesOn === true) this.scheduleFilesAnswers.add(resolvedDecision);
    if (nativeRenderer && entry.stagedAllowSave !== undefined && resolvedDecision.choice.startsWith("allow")) {
      this.stagedAllowSaves.set(resolvedDecision, { save: entry.stagedAllowSave, entry });
    }
    const exactTransition = entry.exactSaveTransition;
    if (nativeRenderer && entry.kind === "out-of-allowed-dir" && resolvedDecision.choice.startsWith("allow")) {
      this.authenticatedDirectoryAnswers.add(resolvedDecision);
    }
    const transition = entry.ruleSaveTransition;
    if (nativeRenderer && resolvedDecision.choice.startsWith("allow")) {
      const permission = transition?.valid && !transition.saving && transition.from !== transition.to
        ? { from: transition.from, to: transition.to } : undefined;
      const approvals = exactTransition?.valid && !exactTransition.saving && exactTransition.from !== exactTransition.to
        ? { from: exactTransition.from, to: exactTransition.to, scope: exactTransition.scope } : undefined;
      if (permission || approvals) this.approvedPolicyMutations.set(resolvedDecision, {
        ...(permission ? { permission } : {}), ...(approvals ? { approvals } : {}),
      });
    }
    if (nativeRenderer && transition?.valid && !transition.saving && transition.from !== transition.to &&
      (resolvedDecision.choice === "allow-once" || resolvedDecision.choice === "allow-session" || resolvedDecision.choice === "allow-always" || resolvedDecision.choice === "deny-once" || resolvedDecision.choice === "deny-always")) {
      this.approvedPolicyTransitions.set(resolvedDecision, { from: transition.from, to: transition.to });
    }
    if (
      entry.hostShellExecutionPermitBinding !== undefined &&
      (resolvedDecision.choice === "allow-once" ||
        resolvedDecision.choice === "allow-session" ||
        resolvedDecision.choice === "allow-always")
    ) {
      hostApprovedOneShotExecutionBindings.set(
        resolvedDecision,
        entry.hostShellExecutionPermitBinding,
      );
    }
    this.decidedCards.set(resolvedDecision, { requestId, sessionId: entry.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID });
    const outputBinding = output?.invocation.binding;
    // The host caller determines who answered.
    logPermissionEvent("approval_decided", {
      requestId: permissionLogId(requestId, "uuid"),
      sessionId: permissionLogId(entry.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
      choice: approvalLogChoice(resolvedDecision.choice),
      ...(outputBinding && {
        answeredBy: approvalAnswererAuditToken(answeredBy),
        itemId: outputBinding.itemId,
        runId: permissionLogId(outputBinding.runId, "uuid"),
        stageId: permissionLogId(outputBinding.stageId, "workflow-stage"),
        attempt: outputBinding.attempt,
        outputId: permissionLogId(outputBinding.outputId, "uuid"),
      }),
    });
    if (Object.hasOwn(APPROVAL_ANSWERER_TRUST_ORIGINS, answeredBy)) mintAnsweredProvenance(resolvedDecision, answeredBy, entry.toolName, entry.invocationToolUseId);
    entry.resolve(resolvedDecision);
    return resolvedDecision;
  }

  // Host cancellation binds the exact pending card and conversation; late renderer answers cannot revive it.
  cancelPendingRequest(
    requestId: string,
    sessionId: string | undefined,
    reason: ApprovalCancellationReason = "caller-abort",
  ): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.sessionId !== sessionId || entry.category !== "tool") return false;

    clearTimeout(entry.timer);
    this.pending.delete(requestId);
    logPermissionEvent("approval_cancelled", {
      requestId: permissionLogId(requestId, "uuid"),
      sessionId: permissionLogId(entry.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
    });
    entry.resolve(hostCancellationDecision(requestId, reason));
    return true;
  }
  // server-side ApprovalRequest snapshot lookup. The userApprovalRecord IPC handler binds to an in-flight request by id and reads the canonical `trustOrigin` / `approvalCacheKey` / `toolName` / `source` from the main-process pending entry rather than trusting the renderer payload. Eliminates the "renderer pretends a different trustOrigin" attack class — a renderer XSS that spoofs `trustOrigin: "user-keyboard"` for an `llm-tool-arg` request can no longer fool the user-approval-store cache identity. Returns `null` when no pending entry exists for `requestId` (e.g. the approval already resolved or timed out).
  getRequestSnapshot(requestId: string): {
    toolName: string;
    toolUseId?: string;
    args: unknown;
    source: ToolSource;
    trustOrigin: string;
    approvalCacheKey: string | undefined;
    approvalMemory: ApprovalMemory | undefined;
    durableApprovalRecordAllowed: boolean;
    persistentAllowAllowed: boolean;
    runStage: ApprovalRequest["runStage"];
    sessionId: string | undefined;
    /** Whose answer "for this conversation" is: the conversation a helper works for, otherwise the asking session. */
    answerSessionId: string | undefined;
    projectCwd: string | undefined;
    shellRule: ShellRuleApproval | undefined;
    shellRuleProjectRoot?: ProjectRuleRootBinding;
    gitBashExecutable?: GitBashExecutableProof;
    floorSessionGrant?: PendingEntry["floorSessionGrant"];
    shellConversationGrant?: PendingEntry["shellConversationGrant"];
    hostShellExecutionPlan?: import("./host-shell-execution-plan.js").HostShellExecutionPlan;
    verifiedShellCommand?: import("./verified-shell-command.js").VerifiedShellCommand;
    egress: (NonNullable<PendingEntry["egressRule"]> & { scopes: readonly EgressGrantScope[] }) | undefined;
    workingDirectoryIdentity: string | undefined;
    riskCeilingAtApproval: RiskLevel | undefined;
    verdictAtApproval: RiskVerdict["level"];
    readjudication: PluginReadjudicationEvidence | undefined;
  } | null {
    const entry = this.pending.get(requestId);
    if (!entry || !isRemoteControllerBoundToSession(entry.remoteControllerAuthority, entry.sessionId)) return null;
    return {
      toolName: entry.toolName,
      ...(entry.invocationToolUseId === undefined ? {} : { toolUseId: entry.invocationToolUseId }),
      args: entry.args,
      // PendingEntry.source can be undefined for legacy callers — default to "builtin" so cache identity is conservative (high-trust source). The strict-record handler additionally validates against the SOT emitter; this default never widens an existing approval.
      source: entry.source ?? "builtin",
      trustOrigin: entry.trustOrigin,
      approvalCacheKey: entry.approvalCacheKey,
      approvalMemory: entry.approvalMemory,
      durableApprovalRecordAllowed: entry.durableApprovalRecordAllowed,
      persistentAllowAllowed: entry.persistentAllowAllowed,
      runStage: entry.runStage,
      sessionId: entry.sessionId,
      answerSessionId: entry.answerSessionId?.() ?? entry.sessionId,
      projectCwd: entry.projectCwd,
      shellRule: entry.shellRule,
      ...(entry.shellRuleProjectRoot === undefined ? {} : { shellRuleProjectRoot: entry.shellRuleProjectRoot }),
      ...(entry.gitBashExecutable === undefined ? {} : { gitBashExecutable: entry.gitBashExecutable }),
      ...(entry.floorSessionGrant === undefined ? {} : { floorSessionGrant: entry.floorSessionGrant }),
      ...(entry.shellConversationGrant === undefined ? {} : { shellConversationGrant: entry.shellConversationGrant }),
      ...(entry.hostShellExecutionPlan === undefined ? {} : { hostShellExecutionPlan: entry.hostShellExecutionPlan }),
      ...(entry.verifiedShellCommand === undefined ? {} : { verifiedShellCommand: entry.verifiedShellCommand }),
      egress: entry.egressRule === undefined ? undefined : {
        ...entry.egressRule,
        scopes: entry.egressScopes ?? [],
      },
      workingDirectoryIdentity: entry.workingDirectoryIdentity,
      riskCeilingAtApproval: entry.riskCeilingAtApproval,
      verdictAtApproval: entry.verdictAtApproval,
      readjudication: entry.readjudication,
    };
  }

  // A status projection uses display-masked fields only, never the raw execution arguments.
  pendingSessionApproval(sessionId: string): PendingApprovalSummary | null {
    for (const entry of this.pending.values()) {
      if (entry.sessionId !== sessionId || !isRemoteControllerBoundToSession(entry.remoteControllerAuthority, entry.sessionId)) continue;
      const request = entry.rendererRequest;
      const args = request?.args;
      const fields = args !== null && typeof args === "object" ? args as Record<string, unknown> : {};
      const target = request?.browserSite ?? request?.outOfAllowedDir?.candidatePath
        ?? request?.egressHost?.host
        ?? [fields.url, fields.path, fields.file_path, fields.command, fields.tabId].find((value): value is string => typeof value === "string")
        ?? entry.toolName;
      return { toolName: entry.toolName, target: maskSensitiveData(target).masked.slice(0, 500) };
    }
    return null;
  }

  /** A conversation moved to another window: its cards leave the old one, and the new one shows them. Nobody else can answer them then. */
  refreshRecipients(): void {
    for (const [requestId, entry] of this.pending) {
      if (entry.rendererRequest === undefined || entry.projectDelivery || entry.unattributedOwner || !entry.sent.to) continue;
      const next = this.cardSurface(entry);
      // One that stays here stays in the window that shows it.
      if (!sameSurface(next, this.liveSurfaceFor(entry.sessionId))) {
        entry.unattributedOwner = entry.sent.to;
        continue;
      }
      if (!next || sameSurface(next, entry.sent.to)) continue;
      const readers = [entry.sent.to, ...this.refetchedBy.get(requestId) ?? []].filter((reader) => !sameSurface(reader, next));
      this.refetchedBy.delete(requestId);
      entry.sent.to = next;
      this.announceSettledToRenderer(requestId, readers);
      void this.present(next, entry.rendererRequest, entry.presentationSignal)
        // The window that opens the conversation asks for its cards as well.
        .catch(() => logPermissionEvent("approval_notification_owner_failed", {
          requestId: permissionLogId(requestId, "uuid"),
          sessionId: permissionLogId(entry.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
          tool: permissionLogId(entry.toolName),
        }, "warn"));
    }
    this.notifyConversationInputHoldChanged();
  }

  // Pending cards for this renderer's current recipients. Reloaded or moved conversations recover their signed cards without disclosing other windows' requests.
  listPendingRendererRequests(surface: SurfaceRef): ApprovalRequest[] {
    const recipient = registeredSurface(surface);
    if (!recipient) return [];
    const out: ApprovalRequest[] = [];
    for (const [id, entry] of this.pending) {
      if (entry.rendererRequest === undefined) continue;
      if (!this.isRendererOwner(entry, recipient)) continue;
      out.push(this.cardFor(recipient, entry.rendererRequest));
      // The reader now draws this card too; tell it when the request settles.
      const readers = this.refetchedBy.get(id) ?? new Set<SurfaceRef>();
      readers.add(recipient);
      this.refetchedBy.set(id, readers);
    }
    return out;
  }

  // the host's own view of a pending out-of-allowed-dir request, for `/allow`. The renderer sends a request id and a sentence. Everything the option table and the selector envelope are built from is read back out of THIS map, so a renderer that lies about a path, a tool name or a set of allowed choices changes nothing: it is describing a request the host resolved. Returns `null` for any other kind, and for a request that already resolved or timed out. `/allow` has no meaning without a live prompt, and a stale id must not produce one.
  getApprovalSentenceState(requestId: string): {
    toolName: string;
    toolCategory: ToolCategory | undefined;
    source: ToolSource;
    candidatePath: string;
    suggestedParent: string | null;
    allowedChoices: readonly ApprovalChoice[] | undefined;
  } | null {
    const entry = this.pending.get(requestId);
    if (!entry || !isRemoteControllerBoundToSession(entry.remoteControllerAuthority, entry.sessionId) || entry.kind !== "out-of-allowed-dir") return null;
    if (!entry.outOfAllowedDir) return null;
    return {
      toolName: entry.toolName,
      toolCategory: entry.toolCategory,
      source: entry.source ?? "builtin",
      candidatePath: entry.outOfAllowedDir.candidatePath,
      suggestedParent: entry.outOfAllowedDir.suggestedParent,
      allowedChoices: entry.allowedChoices,
    };
  }

  get shutdownSignal(): AbortSignal {
    return this.lifetime.signal;
  }

  // Permanently close admission, cancel approval stages, and deny parked requests during app shutdown.
  disposeAll(): void {
    this.lifetime.abort(new HostExitAbortError());
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      logPermissionEvent("approval_cancelled", {
        requestId: permissionLogId(id, "uuid"),
        sessionId: permissionLogId(entry.sessionId ?? UNATTRIBUTED_APPROVAL_SESSION_ID, "session"),
      });
      entry.resolve(hostCancellationDecision(id));
    }
  }

  // Current pending request count (for tests).
  get pendingCount(): number {
    return this.pending.size;
  }

  // Currently active policy (for tests).
  get policy(): PolicyFile {
    return this.currentPolicy;
  }
}
