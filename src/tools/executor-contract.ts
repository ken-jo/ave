import type { ReplayRootBinding } from "../permissions/reviewer/replay-root-binding.js";
import type { PermissionDecisionRequest } from "../permissions/decision-pipeline.js";
import type { PermissionCheckContext } from "../permissions/permission-manager.js";
import type { A2AAgentCausalContext } from "../engine/a2a-agent-message-envelope.js";
import type { RemoteControllerAuthority } from "../shared/chat-origin.js";
import type {
  ApprovalSurface,
} from "../shared/authorization-required.js";
import type { McpUiPayload } from "../mcp/types.js";
import type { BrowserPreviewImage } from "../shared/browser-workspace.js";
import type { SafetyFilterMark } from "../shared/safety-filter.js";
import type { HostShellExecutionPlanAuditProjection } from "../permissions/host-shell-execution-plan.js";
import type { DisposableSubstrate } from "../permissions/sandbox-capability.js";
import type { PluginOperationPrincipal } from "../permissions/plugin-operation-grant.js";
import type { PermissionReviewEvent } from "../shared/permission-review-status.js";
import type { ApprovalMemory } from "../shared/permissions-events.js";
import type { ToolOutputCaptureFactory } from "../shared/tool-output-artifact.js";
import type { RationaleEligibilityProvenance } from "./pipeline/rationale-control.js";
import type { RationaleExecutorControlOutcome } from "./pipeline/rationale-pr1-contract.js";
import type { RationaleHostRuntime } from "./pipeline/rationale-orchestrator.js";
import type { RationaleResumeHostRuntime } from "./pipeline/rationale-resume-runner.js";
import type { PluginOperationInvocationContext } from "./plugin-operation-governance.js";
import type { ToolResultChunkReader } from "./tool-result-chunk.js";
import type {
  ToolCategory,
  ToolResultImage,
  ToolSource,
  ToolTrustOrigin,
} from "./types.js";

export interface ToolOutputOptions { note?: true }

export interface ToolCallMeta {
  groupId: string;
  toolUseId: string;
  displayOrder: number;
  source?: ToolSource;
  category?: ToolCategory;
  pluginId?: string;
  workerId?: string;
  mcpServerId?: string;
  /** Renderer-safe shell projection; never the raw capability or permit. */
  executionPlan?: HostShellExecutionPlanAuditProjection;
  // Renderer-only cancellation marker; model-facing is_error stays true because tool results have no cancellation state.
  cancelled?: boolean;
  hostDenial?: "headless-host-rule-required" | "no-approver";
  hostDenialReason?: "rule-ask-no-approver" | "no-approver";
  /** What the safety filter says about the result. Display only. */
  safetyFilter?: SafetyFilterMark;
  /** Renderer-only page thumbnail from a builtin browser tool. */
  browserPreview?: BrowserPreviewImage;
}

export interface ToolUseBlock {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResult {
  outputArtifact?: import("../shared/tool-output-artifact.js").ToolOutputArtifactInfo;
  tool_use_id: string;
  content: string;
  is_error?: boolean;
  /** Only the original host-marked result carries evidence of inner calls. */
  readonly trustOriginAfter?: ToolTrustOrigin;
  /** Host refusal evidence for workflow verdicts. Tool output cannot set this field. */
  hostRefused?: true;
  /** The host refused the call before the tool ran, so nothing of a page, a server or another program is in the result. */
  refusedBeforeRun?: true;
  /** A helper's answer that holds nothing but what files gave, or nothing of the helper at all. Set for builtin tools only. */
  onlyFileReads?: true;
  /** The command read a secret file, so its output counts like the content of a file (owner answer 2027-01-01). */
  readSecretFile?: true;
  /** How often this exact call was refused for want of an approver since something could last change in this turn. */
  unansweredRefusals?: number;
  uiPayload?: McpUiPayload;
  /** Host-internal raw tool result for non-LLM plugin invocation surfaces. */
  rawResult?: unknown;
  image?: ToolResultImage;
  /** Host-issued renderer-safe shell substrate projection. */
  executionPlan?: HostShellExecutionPlanAuditProjection;
  /** Host-private terminal control. Structural lookalikes are ignored. */
  /** Wall-clock pipeline duration, including every terminal path. */
  durationMs: number;
}

export interface ToolExecutorCallbacks {
  onToolStart?: (name: string, input: Record<string, unknown>, meta: ToolCallMeta) => void;
  // Coalesced, capped display output; final results still arrive through onToolEnd. A note replaces the row's status
  // line instead of joining the output; an empty note clears it.
  onToolOutput?: (name: string, text: string, meta: ToolCallMeta, options?: ToolOutputOptions) => void;
  onPermissionReview?: (event: PermissionReviewEvent) => void;
  onToolEnd?: (
    name: string,
    result: string,
    isError: boolean,
    meta: ToolCallMeta,
    uiPayload: McpUiPayload | undefined,
    durationMs: number,
  ) => void;
}

/** A folder allowed for the conversation and the work its card was about: "edit" (create and edit files), "command", or another file tool by name. */
export interface SessionFolderGrant { readonly directory: string; readonly work: string }

/** What the person allowed for one conversation, read live: nothing is left once the conversation ends. A helper works with those of its conversation. */
export interface ConversationAnswers {
  /** The sessions whose remembered answers count: the conversation, before it the helper that works for it. */
  sessionIds(): readonly string[];
  folders(): readonly SessionFolderGrant[];
  directories(): readonly string[];
  /** The turn holds nothing but the person's words and files it read itself; a helper it starts then works after reading as that turn does. */
  readonly onlyFileReads: boolean;
  /** Set when the turn's own calls carry the other-principal floor for file content, from its own reads alone or not; a helper it starts begins with it. */
  readonly fileContent?: "own-reads" | "other";
  /** Keep a folder answer for the conversation; one given on a helper's card after its conversation ended stays with the helper. */
  allowFolder(directory: string, work?: string): void;
}

export interface ToolPermissionContext {
  /** The host prepared a request-scoped rationale runtime for this invocation. */
  rationaleAvailable?: boolean;
  rationaleProvenance?: RationaleEligibilityProvenance;
  /** A fresh user-requested replay still passes every admission and forced floor. */
  manualRerun?: boolean;
  /** Host provenance; never inferred from argument text. */
  otherPrincipal?: boolean;
  /** Host provenance: the content of the turn's own built-in file reads is its only other principal (rule "Work after reading"). */
  onlyFileReads?: true;
  /** Host provenance: the person's own turn read files; pages, extensions or memory may have come in as well (rule "Work after reading"). */
  readInPersonsTurn?: true;
  /** Host provenance, whoever started the turn: only its own file reads make it another principal's (rule "Reading in Allow mode"). */
  floorFromFileReads?: true;
  /** Host provenance: the schedule's own task woke this conversation, and no other agent's message joined it (rule "Files of a schedule"). */
  wokenBySchedule?: true;
  /** The turn learns that a command contacted a host or ran without isolation, so its output can be another principal's. */
  onOtherCommandContent?: () => void;
  admissionDenial?: PermissionDecisionRequest["admissionDenial"];
  floor?: PermissionDecisionRequest["floor"];
  shellAnalysisLimited?: PermissionCheckContext["shellAnalysisLimited"];
  shellUnresolvedOperand?: PermissionCheckContext["shellUnresolvedOperand"];
  paths?: PermissionCheckContext["paths"];
  secretRead?: boolean;
  headless?: boolean;
  // Native --exec uses headless review but honors the local owner's explicit rules and durable grants first.
  ownerUnattended?: boolean;
  /** Host provenance: the owner's own run that the command line started with Allow. */
  commandLineAllow?: true;
  /** Host-owned UI capability, independent of routine/headless tool scope. */
  approvalSurface?: ApprovalSurface;
  /** Host panel calls retain their execution session but deliver cards through the main-window lane. */
  unattributedApproval?: true;
  allowedPluginIds?: ReadonlySet<string>;
  /** Derived only after hooks finalize the invocation arguments. */
  approvalCacheKey?: string;
  /** What a remembered decision is keyed on; host-derived with approvalCacheKey. */
  approvalMemory?: ApprovalMemory;
  /** Configured project roots only; excludes implicit temp, app-data and scratch grants. */
  projectDirectories?: readonly string[];
  /** Snapshot of user-configured Layer 1 roots. */
  additionalDirectories?: readonly string[];
  /** Fresh accessor used to observe earlier grants in an ordered batch. */
  getAdditionalDirectories?: () => readonly string[];
  trustOrigin: ToolTrustOrigin;
  /** Immutable host-owned remote-controller authority; never a tool or wire field. */
  remoteControllerAuthority?: RemoteControllerAuthority;
  // Host-selected guest for grading process and filesystem effects; never supplied by tools or wire data.
  disposableSubstrate?: DisposableSubstrate;
  disposableShellRoute?: boolean;
  /** Bound to the contained parse and complete filesystem policy before the permission check. */
  windowsNativeInvocation?: PermissionCheckContext["windowsNativeInvocation"];
  containedPowerShellRead?: PermissionCheckContext["containedPowerShellRead"];
  /** Effective cwd from the issued guest route; never supplied by tools or wire data. */
  guestCwd?: string;
  guestHoldsNoRepository?: (folder: string, bare: boolean) => boolean;
  guestPathIsAbsent?: (path: string) => boolean;
  /** Filled by the check: the control folders of new repositories that this one isolated command may create. */
  newRepositories?: { controls: readonly string[] };
  /** Filled by the check: how Ave runs this one line of everyday git work that nobody watches, its remote parts outside the isolation. */
  unattendedGit?: Partial<import("./unattended-git-line.js").UnattendedGitWork>;
  /** Host-derived app identity and optional opaque one-shot grant. Never copied into tool metadata. */
  pluginOperation?: PluginOperationInvocationContext;
  /** The installed extension whose own page makes this call; bound by the host, never by the page. */
  extensionPage?: { readonly pluginId: string; readonly generationId: string };
  /** Host-owned stale-card binding checked against the final resolved registry Tool. */
  expectedMcpServerId?: string;
  /** Recent user-authored intent for reviewer context only. */
  userIntent?: string;
  /** Current assistant step observed by the host; context for logical review, never a grant. */
  currentTaskStep?: string;
  // Host-detected permission-store corruption; never a tool or wire field.
  permissionStoreError?: string;
  onTurnDirectoryGrant?: (approvedDirectory: string) => void;
  /** `work` as in {@link SessionFolderGrant}; absent for a read. */
  onSessionDirectoryGrant?: (approvedDirectory: string, work?: string) => void;
  /** Present where what the person allowed for the conversation holds, also after web or extension content. */
  conversationAnswers?: ConversationAnswers;
}

// Host-private auth lifecycle must never be visible or supplied through plugin permission data.
// Run beforeHandler at the final no-await authorization boundary and settle before releasing the operation lease.
export interface HostPluginAuthLifecycle {
  readonly binding: Readonly<{
    pluginId: string;
    generationId: string;
    toolName: string;
    appSessionId: string;
    accountScopeHash: string;
  }>;
  beforeHandler(
    principal: PluginOperationPrincipal,
    domainKey: string,
  ): void;
  completeSuccess(rawResult: unknown): void;
  completeFailure(reason: unknown): void;
}

/** What the safety filter made of one result. `content` replaces what the model gets. */
export interface CheckedToolResult { mark: SafetyFilterMark; content?: string; held?: true }
export type ToolResultCheck = (result: {
  name: string; input: Record<string, unknown>; content: string; tokenCap: number; signal: AbortSignal | undefined;
}) => Promise<CheckedToolResult | undefined>;

export interface ExecuteOptions {
  /** Reads a finished result before hooks, history and the model do. Set only by a conversation's own rounds. */
  checkToolResult?: ToolResultCheck;
  callbacks?: ToolExecutorCallbacks;
  /** When set, only names advertised in the provider request may be invoked. */
  advertisedToolNames?: ReadonlySet<string>;
  /** The browser action API tool an inner browser_execute call runs. Bound by object, never resolved by name; set only by
   * browser_execute's dispatcher. */
  browserAction?: import("./base.js").Tool;
  /** Called once, right before the bound browser action executes (after its approval), unless it was aborted first. */
  onBrowserActionActing?: () => void;
  /** The dispatching browser_execute call's own signal; set only by its dispatcher. Its abort is the user's Stop. */
  browserCallerAbortSignal?: AbortSignal;
  /** Called at most once per bound browser action, when the host fixes its refusal: before the refusal's bookkeeping,
   * post hooks or audit await, so browser_execute stops its other calls before one approved meanwhile acts. The
   * refused result still follows and carries the refusal's text. */
  onBrowserActionRefused?: () => void;
  /** Final model-facing result, after invocation cleanup; awaited before ordered execution continues. */
  onToolResult?: (result: ToolResult) => void | Promise<void>;
  sessionId?: string;
  overlayTriggerOrigin?: string | null;
  spawnDepth?: number;
  stageSubAgents?: true;
  // Default-project memory selection includes unscoped legacy notes; memory tools must use the same set.
  memoryIncludeUnscoped?: boolean;
  /** Host-minted id of the user row that opened the turn; tools see it as metadata, never as model input. */
  turnMessageId?: string;
  /** True unless the host saw only the user's own keyboard text in this turn; memory_write and memory_delete refuse while true. */
  memoryWriteTainted?: boolean;
  /** Set when the taint is external tool output taken in this turn, so memory tools name that reason (owner decision 2026-12-21). */
  memoryExternalToolResult?: true;
  /** Whether earlier turns may hold outside content; asked only when a task is handed to a sub-agent. */
  earlierOutsideContent?: () => boolean;
  supportsA2AParentDelivery?: boolean;
  approvalReasonPrefix?: string;
  a2aCausalContext?: A2AAgentCausalContext;
  abortSignal?: AbortSignal;
  toolResultChunkReader?: ToolResultChunkReader;
  /** The model round's result cap (`toolResultTokenCap`); without one, `MIN_TOOL_RESULT_TOKENS`. */
  toolResultTokenCap?: number;
  toolOutputCaptureFactory?: ToolOutputCaptureFactory;
  permissionContext?: ToolPermissionContext;
  executionCwd?: string;
  /** Host-issued replay invalidation check; never a permission grant or wire input. */
  replayRootBinding?: ReplayRootBinding;
  /** Host-only pre-dispatch check for a separately approved exact payload. Grants no tool authority. */
  approvedInvocation?: (tool: import("./base.js").Tool, input: Record<string, unknown>) => boolean;
  /** Refresh the answering surface's live authority before the synchronous dispatch check. */
  refreshApprovedInvocation?: () => Promise<boolean>;
  /** Host-only lifecycle for an exact governed auth Tool; never plugin data. */
  pluginAuthLifecycle?: HostPluginAuthLifecycle;
}

export interface ConversationExecuteOptions extends ExecuteOptions {
  executionCwd: string;
}

export type InterceptedMetaToolHandler = (
  toolUse: ToolUseBlock,
) => Promise<ToolResult | null>;

export interface ConversationBatchExecuteOptions extends ConversationExecuteOptions {
  rationaleRuntime?: RationaleHostRuntime;
  interceptedMetaToolHandler?: InterceptedMetaToolHandler;
}

export interface RationaleResumeExecuteOptions extends ConversationExecuteOptions {
  rationaleResumeRuntime?: RationaleResumeHostRuntime;
}

export type ConversationBatchExecutionOutcome =
  | {
      outcome: "completed";
      results: ToolResult[];
    }
  | {
      outcome: "rationale-required";
      completedResults: ToolResult[];
      control: RationaleExecutorControlOutcome;
    };

export const RATIONALE_TERMINAL_STATE_UNKNOWN_RESULT =
  "Rationale-authorized action ran, but its terminal execution state could not be committed. " +
  "The execution outcome is unknown; the action will not be retried automatically.";

export type ToolAuditTerminationReason = "ok" | "ceiling" | "user-abort" | "host-shutdown" | "error" | "indeterminate";
