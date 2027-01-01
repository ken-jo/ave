import type { WorktreeSeedFailure } from "./worktree-seed-failure.js";

/** Workspace refusals have matching reason codes in the catalogs. */
export const WORKSPACE_REFUSALS = [
  "workspace-unavailable", "home-boundary-unverified", "git-unavailable", "inputs-need-project", "seed-too-large", "seed-unreadable", "identity-missing", "volume-unsupported", "workspace-identity-changed",
  "workspace-binding-failed",
] as const;
export type WorkspaceRefusal = typeof WORKSPACE_REFUSALS[number];
export const GIT_LFS_SCAN_WARNING = "workflowTemplates.gitLfsScanWarning";

export interface StageWorkspace {
  root: string;
  kind: "git" | "folder";
  baseCommit?: string;
  gitLfsPointerFiles?: true;
  gitLfsScanWarning?: typeof GIT_LFS_SCAN_WARNING;
}

export type TemplateDecisionActor = { who: string } & (
  | { origin: "local-desktop"; auditId?: never }
  | { origin: "tailnet-surface"; auditId: string }
);
export type TemplateConfirmationOrigin = TemplateDecisionActor["origin"];
export type TemplateScope = { kind: "all" } | { kind: "project"; projectRoot: string };
type StageGate = { type: "human" } | {
  type: "auto";
  pass: { kind: "stage_ok" } | { kind: "check_exit_zero"; command: string }
    // Scheduler predicate labelled as a model judgement; never answers, skips or pre-fills a permission card (D9).
    | { kind: "model_verdict" };
};
export type RequestedOutputKind = "upload" | "send-message" | "publish-post" | "external-write" | "other";
export interface RequestedOutputDecl { kind: RequestedOutputKind; toolName: string; owner: "server" | "plugin" | "host"; ownerId: string }
export interface StageGenerationTool {
  name: string;
  effect: "generate" | "fetch";
  dataSent: boolean;
}
export interface StageEnvelope {
  tools: string[];
  writePaths: string[];
  readRoots: string[];
  network: { host: string; port?: number }[];
  commands: string[];
  mcpReadOnlyTools: string[];
  mcpGenerationTools: StageGenerationTool[];
  pluginGenerationTools: StageGenerationTool[];
  outputs: ("branch" | RequestedOutputKind)[];
  budget: { rounds: number; minutes: number; costUsd: number };
}
export type StageInputDecl = { from: "project"; paths: string[] } | { from: "stage"; stageId: string };
export interface TemplateStage {
  id: string;
  name: string;
  goal: string;
  kind?: "plan";
  inputs: string[];
  toolScope: "read" | "all";
  agentName?: string;
  allowSubAgents: boolean;
  gate: StageGate;
  envelope?: StageEnvelope;
  requestedOutputs?: RequestedOutputDecl[];
  inputFiles?: StageInputDecl[];
  outputs?: string[];
}
interface TemplateEdge { from: string; to: string }
export interface TemplateGraph { stages: TemplateStage[]; edges: TemplateEdge[]; setupCommands?: string[] }
export interface WorkflowTemplate {
  id: string;
  name: string;
  scope: TemplateScope;
  description?: string;
  currentVersion: number;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
}
export interface TemplateVersionPin { templateId: string; version: number; graphHash: string }
type TemplateConfirmation = TemplateVersionPin & TemplateDecisionActor & { at: string };
export interface TemplateVersion extends TemplateGraph, TemplateVersionPin {
  confirmedAt: string;
  confirmation: TemplateConfirmation;
  basedOn?: number;
}
export interface WorkflowTemplateDraftInput extends TemplateGraph {
  name: string;
  scope: TemplateScope;
  description?: string;
  basedOn?: number;
}
export const STAGE_REQUEST_OUTPUT_TOOL = "stage_request_output";
/** The host's run-failure report tool (permission tree, "Unattended lane"): the host adds it to every stage envelope, and an
 * unattended stage may call it to end its own stage as a reported failure with the model's reason. Matched by identity only. */
export const STAGE_REPORT_FAILURE_TOOL = "stage_report_failure";
export const STAGE_REPORT_WHAT_MAX = 500;
export const STAGE_REPORT_EVIDENCE_MAX = 2000;
export interface StageReportedFailure { what: string; evidence?: string }
export function isStageReportFailureTool(tool: { readonly source: string; readonly name: string }): boolean {
  return tool.source === "builtin" && tool.name === STAGE_REPORT_FAILURE_TOOL;
}
export const WORKFLOW_TEMPLATE_PROPOSE_TOOL = "workflow_template_propose";

/** An in-memory draft that can be saved only through template confirmation. */
export interface WorkflowTemplateProposal {
  id: string;
  graphHash: string;
  draft: WorkflowTemplateDraftInput;
}

export function isWorkflowTemplateProposalId(value: unknown): value is string {
  return typeof value === "string" && /^proposal-[0-9a-f-]{36}$/.test(value);
}

interface WorkflowTemplateDraft extends WorkflowTemplateDraftInput {
  graphHash: string;
  revision: string;
  updatedAt: string;
}
export interface ScheduleAttachmentInput extends TemplateVersionPin { scheduleId: string }
/** The pin and scope shown on the local card, plus a new schedule or the routine to reattach. */
export type ScheduleAttachmentRequest = TemplateVersionPin & { expectedScope: TemplateScope; /** The files switch on the card. */ changesProjectFiles?: boolean } & (
  | { scheduleId: string }
  | { schedule: import("./routines-types.js").RoutineSchedule }
);
export type ScheduleAttachment = ScheduleAttachmentInput & TemplateDecisionActor & {
  id: string;
  /** Approved project-registry root, canonicalized at authorization; compared exactly. */
  approvedScope: TemplateScope;
  detachedAt?: string;
  at: string;
};
export interface WorkflowTemplateRecord {
  template: WorkflowTemplate;
  versions: TemplateVersion[];
  scheduleAttachments?: ScheduleAttachment[];
  draft?: WorkflowTemplateDraft;
}
export interface WorkflowTemplateConfirmInput { expectedGraphHash: string; expectedDraftRevision: string }
export interface WorkflowTemplateConfirmResult { version: TemplateVersion; unattended: UnattendedQualification }
export type WorkflowTemplateErrorCode =
  | "invalid-input" | "template-not-found" | "unknown-version" | "graph-hash-mismatch"
  | "confirmed-version-immutable" | "stale-draft" | "no-draft" | "template-archived"
  | "bad-stage-id" | "too-many-entries" | "envelope-refused" | "not-current-version" | "routine-not-found"
  | "scope-changed" | "project-mismatch" | "scope-not-authorised" | "output-not-declared" | "remote-not-configured"
  | "outward-effect-tool" | "tool-effect-unknown"
  | "invalid-template-file" | "invalid-template-run" | "schedule-requires-read-only" | "gate-check-unsupported";
export type WorkflowTemplateIpcResult<T> = { ok: true; value: T } | { ok: false; refusals?: EnvelopeRefusal[]; error: WorkflowTemplateErrorCode | "unauthorized-frame" | "no-store" | "user-gesture-required" | "user-keyboard-required" | "storage-error" };

export const STAGE_TOOL_CALLS_REFUSED = "be_workBoard.stageToolCallsRefused";
export const MAX_STAGE_TOOLCHAIN_ROOTS = 256;

export interface WorkItemStageRun {
  stageId: string;
  attempt: number;
  status: "waiting" | "running" | "awaiting_gate" | "passed" | "failed" | "cancelled" | "rejected";
  failure?: "error" | "gate" | "interrupted" | "denied-tool" | "workspace-lost" | "workspace-revoked" | "budget" | "seed" | "reported";
  /** Present only with `failure: "reported"`: what the stage model said is broken, masked and capped by the host. */
  reportedFailure?: StageReportedFailure;
  failureReason?: typeof STAGE_TOOL_CALLS_REFUSED | `reasonCodes.${WorkspaceRefusal}`;
  taint?: "file-content" | "agent-message";
  workspace?: StageWorkspace & { sealCommit?: string; manifest?: OutputFile[] };
  blocked?: { code: LaneBlockCode; at: string; reason?: IsolationUnproven };
  toolchainReadRoots?: string[];
  seedAttempts?: { attempt: number; failures: WorktreeSeedFailure[] }[];
  requestedOutputs?: RequestedOutput[];
  outputExecutions?: OutputExecution[];
  usage?: { rounds: number; startedAt: string; denials: number; costUsd?: number };
  deniedCalls?: { toolName: string; code: "outside-envelope" }[];
  childSessionId?: string;
  startedAt?: string;
  endedAt?: string;
  /** At most 48,000 characters; the engine truncates before storing. */
  output?: string;
  resultHash?: string;
  gate?: { type: "human"; status: "pending" | "approved" | "changes_requested" | "rejected"; note?: string; decidedAt?: string; revision: number; judgedBy?: "host" | "model" }
    | { type: "auto"; passed: boolean; evidence: string; evaluatedAt: string; judgedBy?: "host" | "model" };
}

export type EnvelopeRefusal = "tools-broader-than-scope" | "host-shell" | "floor-target" | "secret-path" | "user-owned-surface"
  | "outputs-need-human-gate" | "setup-outside-commands" | "bad-stage-id" | "too-many-entries";
type RunPin = TemplateVersionPin;
export type RunAuthoritySource = { kind: "local-create-and-run"; pin: RunPin; projectRoot?: string }
  | { kind: "tailnet-create-and-run"; pin: RunPin; projectRoot?: string }
  | { kind: "schedule-attachment"; attachmentId: string; pin: RunPin; firedAt: string };
export interface RunWorkspace { kind: "git" | "folder"; runRoot: string; branch?: string; baseCommit?: string; outputDir?: string }
export const ISOLATION_UNPROVEN_REASONS = [
  "sandbox-unavailable", "platform-not-qualified", "boundary-unverified", "read-narrowing-unavailable",
] as const;
export type IsolationUnproven = typeof ISOLATION_UNPROVEN_REASONS[number];
type LaneBlockCode = "envelope-missing" | "isolation-unproven" | "lane-unavailable";
interface OutputFile { path: string; sha256: string; size: number }
export interface RequestedOutput { id: string; decl: RequestedOutputDecl; args: string; files?: OutputFile[]; summary: string }
interface OutputExecution { id: string; status: "pending" | "done" | "failed" | "denied"; at?: string; detail?: string }
interface JoinConflict { conflictHash: string; reason: "merge-conflict" | "same-path" | "identity-missing" | "interrupted"; files: { path: string; stageIds: string[] }[]; excerpt?: string }
export interface StageJoin { joinId: string; stageIds: string[]; status: "integrating" | "integrated" | "conflict" | "rejected"; conflictGeneration?: number; conflict?: JoinConflict; decidedAt?: string }
/** The identity and revision of the item as remote Create and run created it. */
export interface RemoteProvisionalStart {
  readonly createdAt: string;
  readonly mutationRevision: string;
  /** Original workspace identity for recovery before a run record exists. */
  readonly workspace?: { readonly runId: string; readonly projectRoot: string };
}
export interface TemplateRunStart extends RunPin {
  source: RunAuthoritySource;
  stageRuns: WorkItemStageRun[];
}
/** The first envelope entry that fails the unattended qualification: stages in graph order, then the collections in this order, then entry order. */
export interface EnvelopeToolRef { stageId: string; collection: "tools" | "mcpReadOnlyTools" | "mcpGenerationTools" | "pluginGenerationTools"; name: string }
/** One answer to "may this version run unattended"; a refusal names its code and, for the two effect codes, the tool. */
export type UnattendedQualification =
  | { ok: true }
  | { ok: false; code: "unattended-not-read-only" }
  | { ok: false; code: "outward-effect-tool" | "tool-effect-unknown"; tool: EnvelopeToolRef };
/** Template-run state. It is stored only in the covered run file, keyed by runId; a board row names its run by runId alone. */
export interface WorkflowRunRecord {
  runId: string;
  /** The board row this run belongs to. A row naming another row's run is refused. */
  itemId: number;
  pin: TemplateVersionPin;
  runStartedBy: RunAuthoritySource;
  startedAt: string;
  stageRuns: WorkItemStageRun[];
  stageJoins?: StageJoin[];
  runWorkspace?: RunWorkspace;
  /** Set by the write that ends the run, together with the final stage states. Absent: the run is not over. The board row's status is
   * shown from this, never the other way round. */
  settled?: { status: "completed" | "denied" | "error" | "cancelled"; at: string };
}
/** invalid: the stored entry is unreadable and stays untouched. pending-review: the run file awaits home content review. too-large: the write would grow the run file past its read limit. */
export type WorkflowRunReadResult = { status: "found"; run: WorkflowRunRecord } | { status: "not-found" | "invalid" | "pending-review" };
export type WorkflowRunListResult = { status: "found"; runs: WorkflowRunRecord[] } | { status: "pending-review" };
export type WorkflowRunWriteResult = { status: "stored"; run: WorkflowRunRecord } | { status: "not-found" | "invalid" | "pending-review" | "refused" | "too-large" };
