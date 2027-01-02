import type { ToolCategory, ToolSource } from "../tools/types.js";
import type { ExecutionMode } from "../shared/permission-mode.js";
import type { UserOwnedSurface, UserOwnedSurfaceChoice } from "../shared/permissions-events.js";
import type { ToolEffectEvidence } from "./tool-effect-evidence.js";
import type { UnattendedStageEntry } from "./unattended-lane-registry.js";
import { decideUnattended, hasUnattendedEnvelopeEvidence, UNATTENDED_DENY_MESSAGE } from "./unattended-lane.js";
import { decideCheckpointedProjectWrite, answersTransferByMode, decideContainedShell, decideHeadlessContainedShell, decideHeadlessProjectWrite, isNativeShellRequest, NO_APPROVER_MESSAGE } from "./headless-decisions.js";

export { NO_APPROVER_MESSAGE } from "./headless-decisions.js";

export type PermissionPipelineOutcome = "allow" | "sandbox-auto" | "ask" | "ask-forced" | "deny";
const PERMISSION_FLOOR_CODES = ["protected-path", "critical-delete", "project-escape", "other-principal", "sandbox-unavailable", "shell-analysis-limit"] as const;
export type PermissionFloorCode = typeof PERMISSION_FLOOR_CODES[number];

/** The floor of a turn that holds another principal's content; `fromFileReads` when that is only what its own file reads returned. */
export function otherPrincipalFloor(reason: string, fromFileReads: boolean | undefined): NonNullable<PermissionDecisionRequest["floor"]> {
  return { code: "other-principal", reason, ...(fromFileReads ? { fromFileReads: true as const } : {}) };
}

/** A result's reason code when it names a floor; other reason codes (rule asks, file-write …) are not floors. */
/** The no-sandbox floor's generic English reason; a specific cause carries its own localized sentence instead. */
export const SANDBOX_UNAVAILABLE_REASON = "The OS sandbox is unavailable, so this shell command would run without isolation; it needs your approval once or for this session.";

export function permissionFloorCode(reasonCode: string | undefined): PermissionFloorCode | undefined {
  return (PERMISSION_FLOOR_CODES as readonly string[]).includes(reasonCode ?? "") ? reasonCode as PermissionFloorCode : undefined;
}

export interface PermissionDecisionRequest {
  tool: { name: string; source: ToolSource; kind: ToolCategory | "mcp" | "file-write"; readOnlyHint?: boolean };
  mode: ExecutionMode;
  headless: boolean;
  /** A page of an installed extension calls that extension's own tool, which is not declared irreversible (owner decision 2026-12-24). */
  ownExtensionPage?: true;
  // A headless Git Bash route with verified home privacy can report a missing saved rule.
  headlessGitBashHost?: true;
  unattended?: UnattendedStageEntry;
  unattendedEffect?: ToolEffectEvidence;
  unattendedInputSummary?: string;
  unattendedCommand?: readonly string[];
  /** The command only makes folders, so there is no file for a checkpoint to keep. */
  onlyMakesFolders?: true;
  unattendedNetwork?: { host: string; port: number; sandboxed: boolean; connection?: true };
  rationaleAvailable?: boolean;
  sessionId?: string;
  ownerAway?: boolean;
  /** A routine turn (scheduled or owner-away authority), not a chat turn the user sent. Default's in-folder auto-allow is for chat turns only (owner decision 2026-12-11). */
  routineTurn?: true;
  automationPause?: { kind: "consecutive" | "total"; reason: string };
  // The canonical key is for policy matching. Envelope membership requires the native resolved runtimePath.
  paths?: readonly { lexical: string; canonical: string; runtimePath?: string; effect: "read" | "write"; newName?: string }[];
  admissionDenial?: { code: string; reason: string };
  /** A critical-delete floor names the root it deletes in target; its reason may be a sentence. */
  floor?: { code: PermissionFloorCode; reason: string; target?: string; /** Set on an other-principal floor that only the turn's own file reads raised. */ fromFileReads?: true; };
  shellAnalysisLimited?: true;
  // The floor is sandbox-unavailable with no other floor behind it, so its card may offer "This session".
  floorSessionEligible?: true;
  // Only the turn's own file reads raised the floor of this write outside the project, so its card may offer "This conversation".
  conversationOffered?: true;
  // The floor the sandbox-unavailable floor stands in front of; it keeps the card from offering "This session".
  competingFloor?: { code: PermissionFloorCode; reason: string };
  exfiltration?: { reason: string };
  // `floorSession`: a "This session" allow approved on this floor's own card in this conversation; ordinary rules never pass a floor.
  // `exactHostRule`: the saved exact rule (its pattern) that matches this whole command when shell containment is unavailable and boot home privacy is verified.
  rules?: { deny?: string; ask?: string; allow?: string; remembered?: string; floorSession?: string; exactHostRule?: string; gitBashHostRule?: string; savedHostAllow?: string };
  ruleAnalysisAsk?: string;
  askRuleSubject?: string;
  askRuleGranted?: true;
  // An attended local shell outside every retained floor: the key its "Allow for this conversation" answer is remembered under.
  shellConversationSubject?: string;
  // This conversation already allowed the same command text, dialect, cwd and route.
  shellConversationGranted?: true;
  // A literal `pwd` or `echo` in an approved project root, outside every retained floor.
  inProjectReadOnly?: true;
  secretRead?: boolean;
  /** For the refusal text: the same file goes out when it is sent in a command of its own. */
  sendAlone?: true;
  // Display-only: what the path evidence matched, for the card's reason line. No stage reads it.
  // `openWrites` stays also when another floor came first: everything the evidence leaves open about the writes.
  pathFacts?: { protectedEntry?: string; secretPattern?: string; deletedRoot?: string; openWrites?: readonly string[] };
  fileWrite?: { insideProject: boolean; checkpointAvailable: boolean; directoryApproved?: boolean; headlessEdit?: { targetEligible: boolean; projectGrant?: string; approvalGeneration?: string; /** The grant is the files switch of a schedule: only what a checkpoint can restore. */ restorable?: true } };
  shell?: { sandboxed: boolean; readOnlyProven: boolean; unproven: boolean; destructive: boolean; escalated?: boolean; /** Rule "Project programs". */ projectWork?: true; /** It only gets an address of this computer or the home network, which the user wrote or not. */ getsOwnAddress?: "written" | "other"; /** A schedule whose switch is on may run this program, but not in this form, or not with the write paths of its stage. */ buildRefused?: { readonly writePaths?: readonly string[] }; /** With nobody there: one plain command that gets an address or sends ordinary project files. The mode answers it. */ transfersByMode?: true; /** A path the command uses could not be read from its text. */ unresolvedPath?: true; ordinaryHost?: true; verifiedHostRead?: true; headlessTargetBlocked?: true; headlessExecution?: true; /** Allow mode: nothing but everyday git work and new repositories. */ gitWorkOnly?: true };
  reviewer?: { level?: "low" | "medium" | "high"; status: "success" | "error" | "abort"; breakerOpen?: boolean };
  manualRerun?: boolean;
  agentBrowser?: true;
  userOwnedSurface?: { kind: UserOwnedSurface; choice: UserOwnedSurfaceChoice };
}

export interface PermissionPipelineDecision {
  outcome: PermissionPipelineOutcome;
  reasonCode: string;
  reason: string;
  reviewRequired?: true;
  requiresCodeCheckpoint?: true;
}

// Whether a forced card for `result` may offer "This session": only the sandbox-unavailable floor with no other floor behind it.
export function offersFloorSessionAllow(result: { readonly pipelineRequest?: PermissionDecisionRequest } | undefined): boolean {
  const request = result?.pipelineRequest;
  return request?.floorSessionEligible === true && request.floor?.code === "sandbox-unavailable";
}

// An exact saved rule passed the no-confinement floor; the reason names the rule.
export const EXACT_HOST_RULE_REASON_CODE = "exact-host-rule";
export const GIT_BASH_HOST_RULE_REASON_CODE = "git-bash-host-rule";
export const SHELL_CONVERSATION_REASON_CODE = "shell-conversation-allow";
export const IN_PROJECT_READ_ONLY_REASON_CODE = "in-project-read-only";

export const VERIFIED_HOST_READ_REASON_CODE = "verified-host-read";
const VERIFIED_HOST_READ_REASON = "The native launch is a verified local read.";
export const HEADLESS_HOST_RULE_REASON_CODE = "headless-host-saved-rule";
export const HEADLESS_HOST_RULE_REQUIRED_CODE = "headless-host-rule-required";
export const HEADLESS_HOST_RULE_REQUIRED_MESSAGE = "Host command skipped: no approver and no matching saved allow rule; do not retry. Run it in an attended session or save an applicable allow rule.";

export const RULE_ASK_NO_APPROVER_CODE = "rule-ask-no-approver";

export function isNoApproverDenial(reasonCode: string | undefined): boolean {
  return reasonCode === "no-approver" || reasonCode === RULE_ASK_NO_APPROVER_CODE;
}

export function isDirectRuleAsk(reasonCode: string | undefined): boolean {
  return reasonCode === "rule-ask";
}

const IN_PROJECT_READ_ONLY_REASON = "A proven read-only command in the project root only prints.";
const SHELL_CONVERSATION_REASON = "You allowed this command for this conversation.";

export const SHELL_ANALYSIS_LIMIT_REASON = "Shell path analysis ran out of budget, so nothing is proven about where this command reads or writes; it needs your approval.";
export const SHELL_UNRESOLVED_OPERAND_REASON = "A path in this shell command is only known when it runs, so nothing is proven about where it reads or writes; it needs your approval.";

// New inputs require a wire field by default. Name the projections whose keys
// differ and explicitly exclude local-only facts. No raw values are copied.
type WireFields<T, Names> = {
  [K in keyof T as K extends keyof Names ? Names[K] & string : K]-?: boolean | string;
};
type PolicyInput = PermissionDecisionRequest;
type PolicyEvidence = Record<string, boolean | string> & WireFields<PolicyInput, {
  tool: "kind"; ownExtensionPage: "ownPage"; headlessGitBashHost: "headlessGit";
  unattendedEffect: "insideEnvelope"; unattendedInputSummary: never; unattendedCommand: "insideEnvelope";
  onlyMakesFolders: "writePath"; unattendedNetwork: "networkConnection"; paths: "writePath";
  routineTurn: "routine"; automationPause: "paused"; admissionDenial: "admissionDenied";
  floorSessionEligible: "eligible"; competingFloor: "competing"; rules: "deny";
  ruleAnalysisAsk: "analysis" | "analysisText"; askRuleGranted: "askGranted"; shellConversationGranted: "conversation";
  inProjectReadOnly: "projectRead"; secretRead: "secret"; fileWrite: "insideProject"; shell: "shellKnown";
  reviewer: "reviewed"; manualRerun: "manual"; userOwnedSurface: "surface";
  sessionId: never; ownerAway: never; shellAnalysisLimited: never; conversationOffered: never;
  askRuleSubject: never; shellConversationSubject: never; sendAlone: never; pathFacts: never;
}> & WireFields<NonNullable<PolicyInput["shell"]>, {
  sandboxed: "sandbox"; readOnlyProven: "readOnly"; getsOwnAddress: "writtenAddress";
  verifiedHostRead: "verified"; headlessTargetBlocked: "blocked"; headlessExecution: "execution"; gitWorkOnly: "git";
  // The host resolves these into the admission and proof flags before deciding.
  buildRefused: never; unresolvedPath: never;
}> & WireFields<NonNullable<PolicyInput["rules"]>, {
  exactHostRule: "exactRule"; gitBashHostRule: "gitRule"; savedHostAllow: "savedHost";
}> & WireFields<NonNullable<PolicyInput["fileWrite"]>, {
  checkpointAvailable: "checkpoint"; headlessEdit: "edit"; directoryApproved: never;
}> & WireFields<NonNullable<PolicyInput["reviewer"]>, { level: "risk"; status: "success" }>;

// Keep paths, raw arguments, session identities, credentials, rule text and
// reviewer prose local. Send only typed observations of this frozen request.
export function policyEvidence(r: PermissionDecisionRequest, projections = false): string {
  const { rules, fileWrite: write, shell } = r;
  return JSON.stringify({
    ...(projections ? { projections: true } : {}),
    kind: ["read", "write", "file-write", "shell", "network", "mcp"].includes(r.tool.kind) ? r.tool.kind : "unsupported",
    mode: r.mode,
    floor: !r.floor ? "none" : r.floor.code === "sandbox-unavailable" ? "sandbox-unavailable" : "other",
    surface: r.userOwnedSurface?.choice ?? "none",
    risk: r.reviewer?.level ?? "unknown",
    admissionDenied: !!r.admissionDenial,
    headless: r.headless,
    paused: !!r.automationPause,
    reviewed: !!r.reviewer,
    success: r.reviewer?.status === "success",
    breakerOpen: !!r.reviewer?.breakerOpen,
    rationaleAvailable: !!r.rationaleAvailable,
    external: r.tool.source === "plugin" || r.tool.source === "mcp",
    mcp: r.tool.source === "mcp",
    readHint: r.tool.readOnlyHint === true,
    ownPage: !!r.ownExtensionPage && r.tool.source === "plugin",
    unattended: !!r.unattended,
    isolation: !!r.unattended && (r.unattended.readOnly || r.unattended.isolation.proven),
    insideEnvelope: hasUnattendedEnvelopeEvidence(r),
    nativeShell: isNativeShellRequest(r.tool),
    networkConnection: r.unattendedNetwork?.connection === true,
    writePath: !r.onlyMakesFolders && !!r.paths?.some(p => p.effect === "write"),
    deny: rules?.deny !== undefined,
    ask: rules?.ask !== undefined,
    allow: rules?.allow !== undefined,
    remembered: rules?.remembered !== undefined,
    floorSession: rules?.floorSession !== undefined,
    exactRule: rules?.exactHostRule !== undefined,
    gitRule: rules?.gitBashHostRule !== undefined,
    savedHost: rules?.savedHostAllow !== undefined,
    askGranted: !!r.askRuleGranted,
    analysis: r.ruleAnalysisAsk !== undefined,
    analysisText: !!r.ruleAnalysisAsk,
    exfiltration: !!r.exfiltration,
    secret: !!r.secretRead,
    manual: !!r.manualRerun,
    agentBrowser: !!r.agentBrowser,
    routine: !!r.routineTurn,
    eligible: !!r.floorSessionEligible,
    competing: !!r.competingFloor,
    terminal: r.userOwnedSurface?.kind === "host-terminal" && r.tool.source === "builtin" && r.tool.name === "terminal_run",
    headlessGit: !!r.headlessGitBashHost,
    projectRead: !!r.inProjectReadOnly,
    conversation: !!r.shellConversationGranted,
    insideProject: !!write?.insideProject,
    checkpoint: !!write?.checkpointAvailable,
    edit: !!write?.headlessEdit,
    target: !!write?.headlessEdit?.targetEligible,
    grant: write?.headlessEdit?.projectGrant !== undefined,
    sandbox: !!shell?.sandboxed,
    readOnly: !!shell?.readOnlyProven,
    unproven: !!shell?.unproven,
    shellKnown: typeof shell?.destructive === "boolean",
    destructive: !!shell?.destructive,
    escalated: !!shell?.escalated,
    ordinaryHost: !!shell?.ordinaryHost,
    verified: !!shell?.verifiedHostRead,
    blocked: !!shell?.headlessTargetBlocked,
    execution: !!shell?.headlessExecution,
    git: !!shell?.gitWorkOnly,
    projectWork: !!shell?.projectWork,
    writtenAddress: shell?.getsOwnAddress === "written",
    transfersByMode: !!shell?.transfersByMode,
  } satisfies PolicyEvidence);
}

export function policyDecision(request: PermissionDecisionRequest, code: string): PermissionPipelineDecision {
  if (!code.startsWith("checkpoint-")) return renderDecision(request, code);
  return { ...renderDecision(request, code.slice("checkpoint-".length)), requiresCodeCheckpoint: true };
}

// Display only. An answer can replace the result's reason, while the original
// question and the explanation for an absent approver must stay the same.
const explanations = new WeakMap<PermissionDecisionRequest, { reason: string; attended: string }>();

export function recordPolicyExplanation(request: PermissionDecisionRequest, reason: string, attended: string): void {
  if (!explanations.has(request)) explanations.set(request, { reason, attended });
}

export function originalPermissionReason(request: PermissionDecisionRequest): string {
  return explanations.get(request)?.reason ?? request.admissionDenial?.reason ?? decidePermission(request).reason;
}

export function attendedExplanation(request: PermissionDecisionRequest): PermissionPipelineDecision {
  const attended = explanations.get(request)?.attended;
  if (attended) return policyDecision(request, attended);
  if (request.admissionDenial) return policyDecision(request, "admission-denied");
  return decidePermission({ ...request, headless: false });
}

function required(value: string | undefined): string {
  if (value === undefined) throw new Error("Missing decision evidence");
  return value;
}

// Both owners use these renderings. A refusal and a rationale request remain
// distinct even when the two cards have the same public reason code.
function renderDecision(request: PermissionDecisionRequest, code: string): PermissionPipelineDecision {
  switch (code) {
    case "rule-deny": return { outcome: "deny", reasonCode: code, reason: required(request.rules?.deny) };
    case "unsupported-tool-kind": return { outcome: "deny", reasonCode: code, reason: "The tool kind is not supported by the permission contract." };
    case "forbidden-unattended":
    case "isolation-unproven":
    case "outside-envelope":
    case "reviewer-denied": return { outcome: "deny", reasonCode: code, reason: UNATTENDED_DENY_MESSAGE };
    case "unattended-ask": return { outcome: "deny", reasonCode: "rule-ask", reason: UNATTENDED_DENY_MESSAGE };
    case "unattended-exfiltration": return { outcome: "deny", reasonCode: "exfiltration-guardrail", reason: UNATTENDED_DENY_MESSAGE };
    case "unattended-review": return { outcome: "deny", reasonCode: "reviewer-denied", reason: UNATTENDED_DENY_MESSAGE, reviewRequired: true };
    case "unattended-envelope": return { outcome: request.tool.kind === "shell" ? "sandbox-auto" : "allow", reasonCode: code, reason: "The confirmed envelope allows this call." };
    case GIT_BASH_HOST_RULE_REASON_CODE: return { outcome: "allow", reasonCode: code, reason: `Saved project rule ${required(request.rules?.gitBashHostRule)} allows this command outside the sandbox.` };
    case HEADLESS_HOST_RULE_REQUIRED_CODE: return { outcome: "deny", reasonCode: code, reason: HEADLESS_HOST_RULE_REQUIRED_MESSAGE };
    case HEADLESS_HOST_RULE_REASON_CODE: return { outcome: "allow", reasonCode: code, reason: "A current saved allow rule matches the host command." };
    case VERIFIED_HOST_READ_REASON_CODE: return { outcome: "allow", reasonCode: code, reason: VERIFIED_HOST_READ_REASON };
    case IN_PROJECT_READ_ONLY_REASON_CODE: return { outcome: "allow", reasonCode: code, reason: IN_PROJECT_READ_ONLY_REASON };
    case SHELL_CONVERSATION_REASON_CODE: return { outcome: "allow", reasonCode: code, reason: SHELL_CONVERSATION_REASON };
    case "floor-session-allow": return { outcome: "allow", reasonCode: code, reason: required(request.rules?.floorSession) };
    case "manual-rerun": return { outcome: "ask", reasonCode: code, reason: "The rerun requires fresh human approval." };
    case RULE_ASK_NO_APPROVER_CODE: return { outcome: "deny", reasonCode: code, reason: NO_APPROVER_MESSAGE };
    case "ask-rule-conversation-allow": return { outcome: "allow", reasonCode: code, reason: "The user approved this invocation for the conversation." };
    case "rule-ask": return { outcome: "ask", reasonCode: code, reason: required(request.rules?.ask) };
    case "rule-analysis-ask": return { outcome: "ask", reasonCode: code, reason: required(request.ruleAnalysisAsk) };
    case "agent-browser-tool": return { outcome: "allow", reasonCode: code, reason: "Browser tool use is allowed; site loads require separate consent." };
    case "review-required": return { outcome: "ask", reasonCode: code, reason: "Automatic review is required.", reviewRequired: true };
    case "user-owned-surface-review": return { outcome: "ask", reasonCode: code, reason: "Logical consistency review is required.", reviewRequired: true };
    case "rule-allow": return { outcome: "allow", reasonCode: code, reason: required(request.rules?.allow) };
    case "remembered-approval": return { outcome: "allow", reasonCode: code, reason: required(request.rules?.remembered) };
    case "exfiltration-guardrail": return { outcome: "ask", reasonCode: code, reason: required(request.exfiltration?.reason) };
    case "secret-read": return { outcome: "ask", reasonCode: code, reason: "Reading this secret file requires approval." };
    case "own-extension-page": return { outcome: "allow", reasonCode: code, reason: "The installed extension's own page calls its own tool." };
    case "read-only-tool": return { outcome: "allow", reasonCode: code, reason: "The tool declares a read-only action." };
    case "ordinary-read": return { outcome: "allow", reasonCode: code, reason: "Ordinary reads are allowed." };
    case "external-tool": return { outcome: "ask", reasonCode: code, reason: "This tool requires approval." };
    case "file-write": return { outcome: "ask", reasonCode: code, reason: "This write requires approval." };
    case "shell-approval": return { outcome: "ask", reasonCode: code, reason: "This shell action requires approval." };
    case "network-approval": return { outcome: "ask", reasonCode: code, reason: "This network action requires approval." };
    case "allow-mode": return { outcome: "allow", reasonCode: code, reason: "The mode allows this action." };
    case "read-only-shell": return { outcome: "allow", reasonCode: code, reason: "The sandboxed shell action is proven read-only." };
    case "written-address": return { outcome: "sandbox-auto", reasonCode: "sandboxed-shell", reason: "The command only gets an address that the user wrote." };
    case "sandboxed-shell": return { outcome: "sandbox-auto", reasonCode: code, reason: "The sandbox confines this shell action." };
    case "restorable-write": return { outcome: "allow", reasonCode: "project-write", reason: "The project write can be restored." };
    case "project-write": return { outcome: "allow", reasonCode: code, reason: "Allow mode edits files in the working and allowed folders." };
    case "standing-project-write-grant": return { outcome: "allow", reasonCode: code, reason: required(request.fileWrite?.headlessEdit?.projectGrant),
      ...(request.fileWrite?.headlessEdit?.restorable ? { requiresCodeCheckpoint: true as const } : {}) };
    case "admission-denied":
      if (request.admissionDenial) return { outcome: "deny", reasonCode: request.admissionDenial.code, reason: request.admissionDenial.reason };
      break;
    case "floor":
      if (request.floor) return { outcome: "ask-forced", reasonCode: request.floor.code, reason: request.floor.reason };
      break;
    case "automation-paused":
      if (request.automationPause) return { outcome: "ask", reasonCode: code, reason: request.automationPause.reason };
      break;
    case "exact-host-rule":
      if (request.rules?.exactHostRule !== undefined) return { outcome: "allow", reasonCode: code, reason: `Saved exact rule ${request.rules.exactHostRule} allows this command without the OS sandbox.` };
      break;
    case "no-approver": return { outcome: "deny", reasonCode: code, reason: NO_APPROVER_MESSAGE };
    case "reviewer-allow": return { outcome: "allow", reasonCode: code, reason: "Automatic review allowed this action." };
    case "reviewer-rationale": return { outcome: "ask", reasonCode: "reviewer-human-required", reason: "Automatic review declined this action; accept, resubmit once with a verified user quote, or ask the user." };
    case "reviewer-human-required": return { outcome: "ask", reasonCode: code, reason: "Automatic review requires human approval." };
    case "user-owned-surface-allow": return { outcome: "allow", reasonCode: code, reason: "The user allowed browser and host terminal actions for the session." };
    case "user-owned-surface-reviewed": return { outcome: "allow", reasonCode: code, reason: "The action follows the user's request." };
    case "user-owned-surface-human-required": return { outcome: "ask", reasonCode: code, reason: "The action needs human confirmation." };
    case "user-owned-surface-ask": return { outcome: "ask", reasonCode: code, reason: "Choose how to approve actions on this user-owned surface." };
  }
  throw new Error("Invalid permission decision");
}

function askHuman(request: PermissionDecisionRequest, reasonCode: string, reason: string): PermissionPipelineDecision {
  return request.headless
    ? { outcome: "deny", reasonCode: "no-approver", reason: NO_APPROVER_MESSAGE }
    : { outcome: "ask", reasonCode, reason };
}

function applyMode(request: PermissionDecisionRequest, reasonCode: string, reason: string): PermissionPipelineDecision {
  if (request.exfiltration && request.headless) return askHuman(request, "exfiltration-guardrail", request.exfiltration.reason);
  if (request.mode === "allow") return { outcome: "allow", reasonCode: "allow-mode", reason: "The mode allows this action." };
  if (request.mode !== "auto") return askHuman(request, reasonCode, reason);

  if (request.automationPause) return askHuman(request, "automation-paused", request.automationPause.reason);
  const reviewer = request.reviewer;
  if (!reviewer) {
    return { outcome: "ask", reasonCode: "review-required", reason: "Automatic review is required.", reviewRequired: true };
  }
  if (!reviewer.breakerOpen && reviewer.status === "success" && (reviewer.level === "low" || reviewer.level === "medium")) {
    return renderDecision(request, "reviewer-allow");
  }
  if (!reviewer.breakerOpen && reviewer.status === "success" && reviewer.level === "high" && request.rationaleAvailable) {
    return renderDecision(request, "reviewer-rationale");
  }
  return renderDecision(request, request.headless ? "no-approver" : "reviewer-human-required");
}

export function isProjectFileEdit(tool: Pick<PermissionDecisionRequest["tool"], "name" | "source">): boolean {
  return tool.source === "builtin" && (tool.name === "write_file" || tool.name === "edit_file" ||
    tool.name === "multi_edit" || tool.name === "apply_patch");
}

/** Applies the ordered stages in docs/architecture/permission-decision-tree.md. */
export function decidePermission(request: PermissionDecisionRequest): PermissionPipelineDecision {
  if (request.admissionDenial) {
    return { outcome: "deny", reasonCode: request.admissionDenial.code, reason: request.admissionDenial.reason };
  }
  if (request.rules?.deny !== undefined) {
    return { outcome: "deny", reasonCode: "rule-deny", reason: request.rules.deny };
  }
  if (!["read", "write", "file-write", "shell", "network", "mcp"].includes(request.tool.kind)) {
    return { outcome: "deny", reasonCode: "unsupported-tool-kind", reason: "The tool kind is not supported by the permission contract." };
  }
  if (request.unattended) return decideUnattended(request);
  if (request.floor) {
    if (request.floor.code === "sandbox-unavailable" && request.competingFloor === undefined &&
      request.rules?.ask === undefined && request.ruleAnalysisAsk === undefined && !request.manualRerun &&
      !request.exfiltration && !request.secretRead && request.automationPause === undefined) {
      const savedRule = request.rules?.gitBashHostRule;
      const headlessHostEligible = !request.userOwnedSurface && !request.agentBrowser;
      if (savedRule !== undefined && (!request.headless || headlessHostEligible)) {
        return { outcome: "allow", reasonCode: GIT_BASH_HOST_RULE_REASON_CODE,
          reason: `Saved project rule ${savedRule} allows this command outside the sandbox.` };
      }
      if (request.headless && request.headlessGitBashHost && headlessHostEligible) {
        return { outcome: "deny", reasonCode: HEADLESS_HOST_RULE_REQUIRED_CODE, reason: HEADLESS_HOST_RULE_REQUIRED_MESSAGE };
      }
    }
    if (request.headless) return { outcome: "deny", reasonCode: "no-approver", reason: NO_APPROVER_MESSAGE };
    if (request.floor.code === "sandbox-unavailable" && request.competingFloor === undefined && request.rules?.ask === undefined &&
      request.ruleAnalysisAsk === undefined && !request.manualRerun && !request.exfiltration && !request.secretRead && request.automationPause === undefined) {
      if (request.inProjectReadOnly) {
        return request.shell?.verifiedHostRead
          ? { outcome: "allow", reasonCode: VERIFIED_HOST_READ_REASON_CODE, reason: VERIFIED_HOST_READ_REASON }
          : { outcome: "allow", reasonCode: IN_PROJECT_READ_ONLY_REASON_CODE, reason: IN_PROJECT_READ_ONLY_REASON };
      }
      if (request.shellConversationGranted) return { outcome: "allow", reasonCode: SHELL_CONVERSATION_REASON_CODE, reason: SHELL_CONVERSATION_REASON };
    }
    if (request.floor.code === "sandbox-unavailable" && request.floorSessionEligible && request.rules?.exactHostRule !== undefined &&
      request.rules.ask === undefined && request.ruleAnalysisAsk === undefined && !request.manualRerun && !request.exfiltration) {
      const { floor: _floor, floorSessionEligible: _eligible, ...ordinary } = request;
      const hostTerminal = request.userOwnedSurface?.kind === "host-terminal" && request.tool.source === "builtin" && request.tool.name === "terminal_run";
      const decided = decidePermission({ ...ordinary, rules: { ...ordinary.rules, allow: request.rules.exactHostRule } });
      if (decided.reasonCode === "rule-allow" || hostTerminal &&
          (decided.reasonCode === "user-owned-surface-allow" || decided.reasonCode === "user-owned-surface-reviewed")) {
        return renderDecision(request, EXACT_HOST_RULE_REASON_CODE);
      }
      if (hostTerminal && decided.outcome === "ask") return decided;
    }
    if (request.floor.code === "sandbox-unavailable" && request.floorSessionEligible && request.rules?.floorSession !== undefined &&
      request.rules.ask === undefined && request.ruleAnalysisAsk === undefined && !request.manualRerun && !request.exfiltration) {
      // The grant answers only this floor: the ordinary stages still decide without a reviewer, and a secret, a destructive command or a surface of the person keeps the floor's card.
      const { floor: _floor, floorSessionEligible: _eligible, reviewer: _reviewer, ...ordinary } = request;
      const decided = decidePermission(ordinary);
      // Owner answer 2027-01-01: the yes for the conversation covers its later commands, so the mode's own card does not stand again. Leaving the folders keeps its own card.
      const coveredCommand = decided.outcome === "ask" && request.tool.kind === "shell" && request.userOwnedSurface === undefined
        && request.shell?.destructive === false && !request.shell.escalated && !request.secretRead && request.automationPause === undefined;
      if (decided.outcome === "allow" || coveredCommand) return { outcome: "allow", reasonCode: "floor-session-allow", reason: request.rules.floorSession };
      if (decided.outcome === "deny") return decided;
    }
    return { outcome: "ask-forced", reasonCode: request.floor.code, reason: request.floor.reason };
  }
  if (request.manualRerun) return askHuman(request, "manual-rerun", "The rerun requires fresh human approval.");
  if (request.rules?.ask !== undefined) {
    if (request.headless) return { outcome: "deny", reasonCode: RULE_ASK_NO_APPROVER_CODE, reason: NO_APPROVER_MESSAGE };
    if (request.askRuleGranted && !request.exfiltration) {
      return { outcome: "allow", reasonCode: "ask-rule-conversation-allow", reason: "The user approved this invocation for the conversation." };
    }
    return { outcome: "ask", reasonCode: "rule-ask", reason: request.rules.ask };
  }
  if (request.headless && request.shell?.ordinaryHost && !request.userOwnedSurface && !request.agentBrowser) {
    // Owner decision 2026-12-25: everyday git work and a new repository in Allow mode need no saved rule.
    if (request.mode === "allow" && request.shell.gitWorkOnly && request.ruleAnalysisAsk === undefined && !request.exfiltration && !request.secretRead) {
      return applyMode(request, "shell-approval", "This shell action requires approval.");
    }
    return request.ruleAnalysisAsk !== undefined || request.rules?.savedHostAllow === undefined
      ? { outcome: "deny", reasonCode: HEADLESS_HOST_RULE_REQUIRED_CODE, reason: HEADLESS_HOST_RULE_REQUIRED_MESSAGE }
      : { outcome: "allow", reasonCode: HEADLESS_HOST_RULE_REASON_CODE, reason: "A current saved allow rule matches the host command." };
  }
  if (request.headless && request.shell?.headlessExecution) {
    return answersTransferByMode(request) ? applyMode(request, "shell-approval", "This shell action requires approval.") : decideHeadlessContainedShell(request);
  }
  if (request.ruleAnalysisAsk !== undefined) {
    return request.userOwnedSurface || request.agentBrowser || request.fileWrite?.headlessEdit
      ? askHuman(request, "rule-analysis-ask", request.ruleAnalysisAsk)
      : applyMode(request, "rule-analysis-ask", request.ruleAnalysisAsk);
  }
  if (request.userOwnedSurface && request.exfiltration) return askHuman(request, "exfiltration-guardrail", request.exfiltration.reason);
  if (request.userOwnedSurface) {
    if (request.headless) return { outcome: "deny", reasonCode: "no-approver", reason: NO_APPROVER_MESSAGE };
    if (request.userOwnedSurface.choice === "allow") return renderDecision(request, "user-owned-surface-allow");
    if (request.userOwnedSurface.choice === "auto") {
      if (request.automationPause) return askHuman(request, "automation-paused", request.automationPause.reason);
      if (!request.reviewer) return { outcome: "ask", reasonCode: "user-owned-surface-review", reason: "Logical consistency review is required.", reviewRequired: true };
      if (request.reviewer.status === "success" && request.reviewer.level === "low" && !request.reviewer.breakerOpen) return renderDecision(request, "user-owned-surface-reviewed");
      return renderDecision(request, "user-owned-surface-human-required");
    }
    return renderDecision(request, "user-owned-surface-ask");
  }
  if (request.agentBrowser) {
    if (request.headless) return { outcome: "deny", reasonCode: "no-approver", reason: NO_APPROVER_MESSAGE };
    if (request.exfiltration) return askHuman(request, "exfiltration-guardrail", request.exfiltration.reason);
    return { outcome: "allow", reasonCode: "agent-browser-tool", reason: "Browser tool use is allowed; site loads require separate consent." };
  }
  if (request.fileWrite?.headlessEdit) return decideHeadlessProjectWrite(request);
  if (request.rules?.allow !== undefined) {
    return { outcome: "allow", reasonCode: "rule-allow", reason: request.rules.allow };
  }
  if (request.rules?.remembered !== undefined) {
    return { outcome: "allow", reasonCode: "remembered-approval", reason: request.rules.remembered };
  }
  if (request.exfiltration) return applyMode(request, "exfiltration-guardrail", request.exfiltration.reason);
  if (request.secretRead) return applyMode(request, "secret-read", "Reading this secret file requires approval.");
  if (request.ownExtensionPage && request.tool.source === "plugin") {
    return { outcome: "allow", reasonCode: "own-extension-page", reason: "The installed extension's own page calls its own tool." };
  }
  if (request.tool.kind === "mcp" || request.tool.source === "mcp") {
    return request.tool.readOnlyHint === true
      ? { outcome: "allow", reasonCode: "read-only-tool", reason: "The tool declares a read-only action." }
      : applyMode(request, "external-tool", "This tool requires approval.");
  }
  if (request.tool.kind === "read") return { outcome: "allow", reasonCode: "ordinary-read", reason: "Ordinary reads are allowed." };
  if (request.tool.kind === "file-write" || request.tool.kind === "write") {
    const checkpoint = decideCheckpointedProjectWrite(request);
    return checkpoint ?? applyMode(request, "file-write", "This write requires approval.");
  }
  if (request.tool.kind === "shell") {
    const shell = request.shell;
    const contained = decideContainedShell(request);
    if (contained) return contained;
    if (!request.headless && request.mode !== "allow" && shell?.ordinaryHost && shell.verifiedHostRead) {
      return { outcome: "allow", reasonCode: VERIFIED_HOST_READ_REASON_CODE, reason: VERIFIED_HOST_READ_REASON };
    }
    if (!request.headless && request.inProjectReadOnly) return { outcome: "allow", reasonCode: IN_PROJECT_READ_ONLY_REASON_CODE, reason: IN_PROJECT_READ_ONLY_REASON };
    if (!request.headless && request.shellConversationGranted) return { outcome: "allow", reasonCode: SHELL_CONVERSATION_REASON_CODE, reason: SHELL_CONVERSATION_REASON };
    return applyMode(request, "shell-approval", "This shell action requires approval.");
  }
  if (request.tool.kind === "network") return applyMode(request, "network-approval", "This network action requires approval.");
  return { outcome: "deny", reasonCode: "unsupported-tool-kind", reason: "The tool kind is not supported by the permission contract." };
}
