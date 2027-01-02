import { isDeepStrictEqual } from "node:util";
import { bindRemoteControllerToSession, type OwnComputerAuthority } from "../shared/chat-origin.js";
import { logPermissionEvent, permissionLogId, permissionLogReasonCode } from "../lib/permission-log.js";
/** Spawn isolated child history with scoped tools, a host-assigned round budget, labeled approval prompts, and streamed status.
 * Only an opted-in workflow stage can expose agent_spawn inside a child loop. */
import { BROWSER_CODE_METHODS } from "../shared/browser-tools.js";
import { rethrowLocalityFailure, withLocalityDecision } from "../shared/local-path-io.js";
import { isStageReportFailureTool, STAGE_REPORT_FAILURE_TOOL, STAGE_REQUEST_OUTPUT_TOOL } from "../shared/workflow-template-types.js";
import { normalizeSessionMetadata, SessionMetadataCorruptError, SessionTranscriptCorruptError, type ListSessionsOptions, type RestoredSubAgentSession, type SessionListEntry, type SessionMetadata } from "../memory/session-repository.js";
import {
  SUBAGENT_MAX_ROUNDS_DEFAULT,
  SUBAGENT_MAX_ROUNDS_MIN,
} from "../shared/subagent-policy.js";
import { ConversationLoop, type ConversationLoopDeps, type GuidanceDropReason } from "./conversation-loop.js";
import { trackCodeCheckpointChild } from "../memory/code-checkpoints.js";
import { endShellSession } from "../tools/shell-tools.js";
import { endSessionScopedPermissions } from "../permissions/session-scope-end.js";
import { canonicalizePathForMatch } from "../permissions/sensitive-paths.js";
import { updateApprovalSurface } from "../permissions/approval-surface-registry.js";
import type { ChatRouteRef } from "../shared/chat-route.js";
import { chatRouteModelName, conversationModelOverride } from "./conversation-route.js";
import type {
  DelegatedTask,
  RunTurnOptions,
  TurnResult,
  TurnCallbacks,
  TurnInputRequired,
  TurnStopReason,
  WorkspaceRootRevocationOptions,
} from "./turn/types.js";
import {
  GUIDE_JOINED_MAX_CHARS,
  GUIDE_MAX_CHARS,
} from "./turn/guidance-limits.js";
import { createReadToolResultChunkTool } from "../tools/tool-result-chunk.js";
import { boundStageWorkspace, isOwnStageWorkspacePath, isStageWorkspacesPath } from "../permissions/stage-workspace-binding.js";
import { isUnattendedReadTool } from "../tools/base.js";
import type { Tool } from "../tools/base.js";
import type { ConversationAnswers } from "../tools/executor-contract.js";
import { CALL_TOOL_NAME, TOOL_SEARCH_TOOL_NAME, type ToolRegistry } from "../tools/registry.js";
import { type MemoryManager } from "../memory/memory-manager.js";
import { errorMessage } from "../shared/error-message.js";
import { isValidSessionId } from "../shared/session-id.js";
import { projectBasename, projectRootEquals } from "../shared/project-identity.js";
import type {
  ApprovalPort,
  ApprovalDecision,
  ApprovalRequestInput,
  PendingApprovalSummary,
} from "../permissions/approval-gate.js";
import { forwardPendingAnswerRequest, type PendingAnswerBinding } from "../permissions/pending-answer-policy.js";
import {
  isModelComplexityLevel,
  resolveModelForComplexity,
} from "../shared/model-complexity-map.js";
import {
  isLLMVendor,
  isModelAvailableForVendor,
} from "../shared/llm-vendor-defaults.js";
import {
  MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH,
  type SubscriptionChatRuntimeSelection,
} from "../shared/subscription-runtime.js";
import {
  resolveAgentMode,
  type AgentModeConfig,
} from "../shared/agent-mode-map.js";
import { createLogger } from "../lib/logger.js";
import { t } from "../i18n/index.js";
import { SubAgentTranscriptAccumulator } from "./subagent-transcript.js";
import type { ChatEntry } from "../lib/chat-stream-state.js";
import { serializeHistoryMessage, type SerializedHistoryMessage } from "../shared/chat-history.js";
import { isToolResultStubContent } from "../shared/tool-result-stub.js";
import { maskSensitiveData } from "../shared/dlp.js";
import { createDlpSafeUuid, createNamespacedSessionId } from "../shared/dlp-safe-id.js";
import { renderAgentProfilePrompt } from "./agent-profile-prompt.js";
import type { GenericMessage } from "./llm/types.js";
import { cachedLiveModelIds } from "./llm/model-list.js";
import type {
  A2ASubAgentMessageBus,
  DeliverToParentInput,
  DeliverToParentResult,
  ParentWakeHandler,
  ResolvedSubAgentAddress,
} from "./a2a-subagent-message-bus.js";
import type { ParentMailboxEntry } from "./subagent-message-mailbox.js";
import type {
  A2AAgentMessageBus,
  A2AStagedQuestionDelivery,
} from "./a2a-agent-message-bus.js";
import type { A2AAgentMailboxEntry } from "./a2a-agent-message-mailbox.js";

import { parseWorkBoardOriginSessionId, workBoardOriginSessionId } from "../shared/work-board-types.js";
import { hasControlChars } from "../shared/display-safe-text.js";
import {
  formatParentDirective,
  formatUserSteerDirective,
  hasUnsafeDirectiveControlChars,
  PARENT_DIRECTIVE_MAX_CHARS,
  type ParentDirectiveDeliveryResult,
  type ParentDirectiveDropReason,
  type WorkBoardSteerDeliveryResult,
  type WorkBoardSteerDropReason,
} from "./parent-directive.js";
import type {
  ParentDirectiveEntry,
  ParentDirectiveMailbox,
} from "./parent-directive-mailbox.js";
import {
  causalContextForEnvelopes,
  isSafeA2AStructuralId,
  type A2AAgentCausalContext,
} from "./a2a-agent-message-envelope.js";
import type {
  A2AAgentSendAuditInput,
  A2AAgentSendRequest,
  A2AAgentSendResult,
  ResolveSubAgentPeerResult,
  ResolvedA2ASender,
} from "./a2a-agent-message-envelope.js";
import {
  A2ATaskState,
  A2A_HANDLER_ID_PATTERN,
  A2A_ROLE_AGENT,
  canTransitionA2ATaskState,
  isA2ATerminalTaskState,
  projectSubAgentResultState,
  projectSubAgentRunState,
  subAgentRunStatusFromTaskState,
  type A2AProjectedTaskState,
} from "../shared/a2a.js";
import {
  type SessionActivity,
  type SessionActivitySnapshot,
  storedSubAgentModel,
  type SubAgentModel,
  type SubAgentRunStatus,
  type SubAgentSuspension,
} from "../shared/subagent-events.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import type { ApprovalSurface } from "../shared/authorization-required.js";
import { nobodyToAsk } from "../shared/turn-start.js";
import { currentEffectGateContext } from "../permissions/effect-enforcement.js";
import { sessionAuthorityWithheld, turnExtensionPolicyContext, withholdSessionAuthorityForLifetime } from "../shared/turn-extension-policy.js";
import { admittedUnattendedStage, endUnattendedStage, inheritUnattendedStage, registeredUnattendedStageOf } from "../permissions/unattended-lane-registry.js";
import { holdJobShellToFolder } from "../permissions/own-computer-job-shell.js";
import { createToolEffectResolver, unattendedEnvelopeTool } from "../permissions/tool-effect-evidence.js";
import type { StageEnvelope } from "../shared/workflow-template-types.js";
import { cannotBeRead, knownMetadata, metadataIfReadable, type SessionMetadataRead } from "../memory/session-metadata-read.js";
const log = createLogger("ave");

function maskSubAgentText(text: string): string {
  return maskSensitiveData(text).masked;
}

const BROWSER_ACTION_NAMES: ReadonlySet<string> = new Set(Object.values(BROWSER_CODE_METHODS));

/** Tool scopes are explicit: parent-all minus the blocklist, nonempty exactly minus the blocklist, or deny-all.
 * Recovery reads remain scoped to the child history. agent_send is granted separately; resume never expands source authority from the current parent registry. */
export type SubAgentToolScope =
  | { readonly kind: "parent-all" }
  | { readonly kind: "exactly"; readonly names: readonly string[] }
  | { readonly kind: "deny-all" };

/**
 * The scope kinds a spawn can freeze into session metadata. `parent-all` is not
 * one: a spawn persists the names it RESOLVED, never "whatever the parent holds
 * at the time", which is what makes the resume guarantee in
 * {@link SubAgentToolScope} a property of the type rather than a convention.
 */
export type PersistedSubAgentToolScope = Exclude<SubAgentToolScope, { kind: "parent-all" }>;

/** @see SubAgentToolScope */
export const PARENT_ALL_TOOL_SCOPE: SubAgentToolScope = Object.freeze({
  kind: "parent-all",
} as const);

/** @see SubAgentToolScope */
export const DENY_ALL_TOOL_SCOPE: PersistedSubAgentToolScope = Object.freeze({
  kind: "deny-all",
} as const);

/** A scope naming exactly these tools. Empty is a construction-time error rather than a quiet `deny-all` or a quiet `parent-all`: those two traded places for as long as one array carried both, and a
 * caller that derives its names from a registry query has to learn that the query returned nothing, not run with whatever the empty result happens to mean at the site it reaches. @see SubAgentToolScope */
export function exactToolScope(names: readonly string[]): PersistedSubAgentToolScope {
  if (names.length === 0) {
    throw new Error(
      "sub-agent tool scope: an `exactly` scope needs at least one tool name (an empty grant is deny-all)",
    );
  }
  return Object.freeze({ kind: "exactly", names: Object.freeze([...names]) } as const);
}

/** Encode a frozen grant as the `sourceTools` field of sub-agent session metadata. Paired with {@link
 * fromPersistedToolScope}: these two are the only places the on-disk shape and the meaning are converted into each other. @see SubAgentToolScope */
export function toPersistedToolScope(scope: PersistedSubAgentToolScope): string[] {
  return scope.kind === "deny-all" ? [] : [...scope.names];
}

/** Decode persisted `sourceTools` back into a scope. `null` means the record cannot be read as one at all, and a resume refuses rather than guessing. `wireBound` supplies the one thing the stored array cannot say
 * about itself: an empty list is a deliberate `deny-all` for an A2A-wire task, because the wire path is the only one that can spawn with no tools, and is corruption or tampering for anything else. @see SubAgentToolScope */
export function fromPersistedToolScope(
  persisted: readonly string[] | undefined,
  wireBound: boolean,
): PersistedSubAgentToolScope | null {
  if (persisted === undefined) return null;
  if (persisted.length === 0) return wireBound ? DENY_ALL_TOOL_SCOPE : null;
  return exactToolScope(persisted);
}

export interface SubAgentSpawnInput {
  title: string;
  instructions: string;
  /** The caller can continue the child by its id, so a passing failure of the model service pauses it. */
  continuable?: boolean;
  /** Host-visible run id created by the `agent_spawn` tool. */
  spawnId?: string;
  /** Parent `agent_spawn` tool_use id, persisted as the reload join key. */
  toolUseId?: string;
  /** The child's tool grant. Required, and with no default: which of the three grants a run gets is the
   * caller's decision to state, not the runner's to infer from an omission. See {@link SubAgentToolScope}. */
  toolScope: SubAgentToolScope;
  /** Host-assigned round budget for the child loop, in assistant rounds. The LLM cannot pick this: the `agent_spawn` tool no longer exposes a `maxTurns` schema field. It is set ONLY by host callers that run a sub-agent for a FIXED-shape task (e.g. WorkBoardEngine's plan/execute
   * phases) and know the right budget for that phase. When absent, the budget is the user's configured `chat.subAgentMaxRounds` and finally `MAX_TURNS_DEFAULT`; see `spawn()`. This is host policy, not an LLM-tunable knob, so it is intentionally not surfaced in the tool schema. */
  maxRounds?: number;
  /** Host-only round admission for an unattended stage and its descendants. */
  claimRound?: () => boolean;
  /** Origin session id; audit attribution, and the conversation a tier-2 approval answer is attributed to when this run has one. */
  originSessionId?: string;
  /** The task the PARENT wrote, before any agent-profile body is rendered around it. Only a caller that can vouch for that sets it, and only a run that has it can have its child's approvals routed to its parent. Separate from `instructions`
   * because `instructions` is what the CHILD is given, which for a profile spawn is the profile body followed by the task. A judgement made against the profile body is a judgement against a role description that justifies almost anything. */
  parentAuthoredTask?: string;
  /** Picks the sub-agent's model by its task. Set only by callers whose sub-agents take part in that choice. */
  delegatedTask?: DelegatedTask;
  /** Authorized project root inherited from the spawning conversation/work item. */
  projectRoot?: string;
  /** Human-readable project name paired with the project root. */
  projectName?: string;
  /** Agent profile's `model:` frontmatter. May be a complexity tier ("low" / "mid" / "high"), an explicit vendor-specific model ID, or undefined.
   * Resolved against the active vendor in `spawn()`; an unresolvable value leaves the child on the parent's model (design- intent fallback, logged for audit). */
  profileModel?: string;
  /** Agent profile mode for session metadata, lifecycle hooks, and the mode preamble. */
  profileMode?: string;
  /** Whether to prepend the working posture and skill recommendations. Defaults to true. */
  includeModePreamble?: boolean;
  /** Trusted host execution mode; never accepted from the child model. */
  background?: boolean;
  /** Host-only: no turn starts this run, and the app can ask somebody for it. A run that a turn starts takes that over from the turn instead. Without
   * either, nobody is there. */
  attended?: true;
  /** Host-only: what the person allowed in the conversation this run helps; absent for work of a phone, another computer, a schedule or a template. */
  conversationAnswers?: ConversationAnswers;
  /** Host-only: the instructions quote data that came from files, so the child's first turn starts at that trust origin. */
  hostInputTaint?: "file-content";
  /** Host-only: marks the child as one stage of an unattended workflow run. Minted by the stage scheduler, never by a model or a renderer. */
  unattendedStage?: { runKey: string; stageId: string };
  /** Host-only stage intake, scoped to this child and never inherited. */
  stageOutputTool?: Tool;
  /** Host-only run-failure report tool bound to this stage. Offered only to an unattended stage whose linked envelope lists it. */
  stageFailureTool?: Tool;
  /** Host-only: a job the owner wrote on another of their computers. The run acts as that remote user, not as an agent's child. */
  ownComputer?: OwnComputerAuthority;
  /** Host-only lifetime and policy binding for descendants of an opted-in stage. */
  stageSubAgents?: { stageName: string; runKey: string; max: number };
}

interface StageSubAgentScope {
  child: ConversationLoop;
  maxRounds: number;
  unattendedStage: SubAgentSpawnInput["unattendedStage"];
  hostInputTaint: SubAgentSpawnInput["hostInputTaint"];
  authority: NonNullable<SubAgentSpawnInput["stageSubAgents"]>;
  bind: NonNullable<SubAgentSpawnCallbacks["onStageSubAgentLinked"]>;
  spawned: number;
  stop: AbortController;
  signal: AbortSignal;
  pending: Set<Promise<SubAgentSpawnResult>>;
}

type StageSubAgentInput = Pick<SubAgentSpawnInput,
  "title" | "instructions" | "spawnId" | "toolUseId" | "toolScope" | "profileModel" | "profileMode" | "delegatedTask"> & {
    approvalProvenance?: SubAgentApprovalProvenance | null;
  };

export interface SubAgentActivityUpdate {
  /** Full child transcript snapshot as `ChatEntry[]` (the shared chat model). Idempotent replace; the consumer
   * overwrites the spawn's entries with this array rather than appending. Already DLP-masked at the accumulator source. */
  entries: ChatEntry[];
  toolCallCount: number;
  model?: SubAgentModel;
}

export interface SubAgentSpawnResult {
  /** Host evidence for the current wire continuation only. Never inferred from text or counts. */
  continuationNotStarted?: true;
  summary: string;
  toolCallCount: number;
  turnCount: number;
  childSessionId: string;
  /** Final child transcript as `ChatEntry[]`. Embedded verbatim in the `agent_spawn` tool result so a reloaded session can
   * rebuild the sub-agent tab's full transcript without any live event stream (persistence parity). Already DLP-masked. */
  entries: ChatEntry[];
  /** Structural success signal. `true` only when the child loop completed a clean `runTurn` (the `summary` is the agent's final message). `false` when the run could not produce a real result; the LLM provider was not configured, or the child loop threw; in which case
   * `summary` carries the error text and {@link error} repeats it. Callers (WorkBoardEngine, agent_spawn) MUST branch on this rather than treating any returned `summary` as a completed run: a failed run that surfaced its error string as `summary` must not be recorded as success. */
  ok: boolean;
  /** Host-observed failure of every tool call in a nonempty turn. */
  allToolCallsRefused?: true;
  /** Failure reason when `ok === false`. Absent on a clean completion. */
  error?: string;
  /** Why the child loop stopped, forwarded verbatim from the child's `runTurn`. Undefined when the
   * child threw before returning a turn result (in that case `ok === false` already signals the failure). */
  stopReason?: import("./turn/types.js").TurnStopReason;
  /** Live, host-issued authorization terminal from the child loop. This field is intentionally not reconstructed from persisted metadata:
   * process-local issuer identity is what lets the trusted agent_spawn builtin propagate it without accepting child text or stored JSON as authority. */
  /** A resumable terminate-and-return wait. Budget and question waits share the same mechanism; the typed reason tells the caller how to continue. */
  suspension?: SubAgentSuspension;
  /** Temporary compatibility alias derived from suspension. `true` when the child hit its host-assigned round budget (stopReason "round-cap") before producing a natural end_turn; i.e. the sub-agent ran out of rounds with WORK STILL PENDING. `summary` then holds the PARTIAL output (last assistant text), not a finished answer. This is distinct
   * from `ok === false` (a failed spawn): an incomplete run is a SUCCESSFUL run that simply did not finish. The parent (agent_spawn tool result) surfaces this so the parent LLM can decide whether to re-spawn / continue the task rather than treating the truncated summary as complete. Absent/false on a clean end_turn or any non-budget stop. */
  incomplete?: boolean;
  /** Permanent exhausted or invalid refusals run no turn and must never suggest retrying the same ID.
   * Absent refusal means transient failure or a non-resume result; the discriminant accompanies ok === false. */
  resumeRefusal?: "invalid" | "exhausted";
  /** The child's tool trust origin when its turn ended. Absent when the turn did not report one; a caller must then assume the worst. */
  endTrustOrigin?: import("../tools/types.js").ToolTrustOrigin;
  /** A helper of the conversation whose one run took in nothing but files, by the host's own record. Absent for a resumed run: what an earlier run read is not known here. */
  onlyFileReads?: true;
}

// A failed attempt can leave the child waiting. Only a successful terminal commit
// closes that wait. Keep this evidence local to the result, outside its wire shape.
const terminalResumeFailures = new WeakSet<SubAgentSpawnResult>();

export function isTerminalResumeFailure(result: SubAgentSpawnResult): boolean {
  return terminalResumeFailures.has(result);
}

/** SOT for "can this persisted child be resumed": the resume gate in `resumeWithPolicy` accepts only INPUT_REQUIRED, and it consumes this same predicate. `agent_list` advertises resumability through
 * it too, so the two can never drift. (They did once: agent_list offered SUBMITTED/WORKING ids the gate then rejected, and the error path's retry guidance turned that into a guided infinite retry.) */
export function isResumableSubAgentTaskState(
  taskState: string | undefined,
): boolean {
  return taskState === A2ATaskState.INPUT_REQUIRED;
}

export interface SubAgentSpawnCallbacks {
  /** Fired as soon as a fresh spawn has an addressable child session id. This happens before the first child LLM round, so background
   * `agent_spawn` can return a durable handle immediately and the live viewer can join later activity against the same persisted session. */
  onLinked?: (link: { childSessionId: string }) => void;
  /** Link a stage descendant to its host-owned workspace and permission scope. Returns its teardown. */
  onStageSubAgentLinked?: (sessionId: string, title: string) => () => void;
  /** Resume setup reached a durable WORKING state and its active lease exists. */
  onReady?: (link: { childSessionId: string }) => void;
  /** Fired whenever the child loop produces new transcript content (tool start/end, permission review, completed
   * assistant round). Carries the full `ChatEntry[]` snapshot so the consumer swaps the whole child transcript. */
  onActivity?: (update: SubAgentActivityUpdate) => void;
  onError?: (message: string) => void;
  onToolRefused?: (toolName: string) => void;
  /** Finalize synchronously publishes result and terminal notification at most once.
   * Interrupt requests may mark cancellation earlier but must not publish an outcome before the child unwinds. */
  onTerminal?: (result: SubAgentSpawnResult) => void;
}

export interface A2AWireSpawnCallbacks extends SubAgentSpawnCallbacks {
  /** Required wire-only barrier. The runner awaits this after child metadata is durable and before exposing the link or touching the provider. */
  onDurablyLinked: (link: { childSessionId: string }) => void | Promise<void>;
}
/** Remote-controlled portion of a new A2A wire task. */
export interface A2AWireSpawnRequest {
  messageText: unknown;
}

/** Remote-controlled portion of an A2A wire continuation. */
export interface A2AWireResumeRequest {
  resumeId: unknown;
  messageText: unknown;
}

/** Host-resolved profile/project binding. No wire field can populate this. */
export interface A2AWireHostBinding {
  handlerId: string;
  profile: {
    name: string;
    body: string;
    sourceTools: readonly string[];
    model?: string;
    mode?: string;
  };
  project: {
    root: string;
    name?: string;
  };
}

/** Host-only handler binding used to authorize a wire continuation. */
export interface A2AWireResumeBinding {
  handlerId: string;
}

export interface A2AWireRunSnapshot {
  childSessionId: string;
  title: string;
  taskState: A2AProjectedTaskState;
  updatedAt?: string;
  continuationNotStarted?: true;
  summary?: string;
  error?: string;
  stopReason?: TurnStopReason;
  suspension?: SubAgentSuspension;
}

export type A2AWireCancelResult =
  | { ok: true; run: A2AWireRunSnapshot }
  | {
      ok: false;
      reason: "task-not-found" | "task-not-cancelable" | "storage-failed";
      run?: A2AWireRunSnapshot;
    };

const A2A_WIRE_APPROVAL_REASON_PREFIX = "[A2A Wire]" as const;
const A2A_WIRE_ID_MAX_CHARS = 256;
// Brackets on top of the control class: a label is spliced into the bracketed `[A2A Wire]` approval prefix, so one in the value could forge a second tag.
const A2A_WIRE_LABEL_BRACKET = /[\[\]]/;

interface SubAgentExecutionPolicy {
  inputOrigin: "agent-message";
  approvalReasonPrefix: typeof A2A_WIRE_APPROVAL_REASON_PREFIX;
  wireBinding: {
    handlerId: string;
    internalOriginSessionId: string;
  };
}

function buildA2AWireInternalOrigin(handlerId: string): string {
  const handlerTag = sha256Hex(handlerId).slice(0, 8);
  return createNamespacedSessionId("a2a-wire", handlerTag);
}

function canonicalizeA2AWireMessage(messageText: unknown): string | null {
  if (typeof messageText !== "string") return null;
  const masked = maskSubAgentText(messageText).trim();
  return masked.length > 0 && masked.length <= GUIDE_MAX_CHARS ? masked : null;
}

/** A wire child/resume id is a session id (`sub-<tag>-<uuid>`). */
function isValidA2AWireId(value: unknown): value is string {
  return isSafeA2AStructuralId(value)
    && value.length <= A2A_WIRE_ID_MAX_CHARS
    && isValidSessionId(value);
}

/** A wire handler id is an A2A handler name (`shared/a2a.ts`), not a session id. */
function isValidA2AWireHandlerId(value: unknown): value is string {
  return isSafeA2AStructuralId(value)
    && value.length <= A2A_WIRE_ID_MAX_CHARS
    && A2A_HANDLER_ID_PATTERN.test(value)
    && maskSensitiveData(value).detections.length === 0;
}

function isValidOptionalA2AWireText(
  value: unknown,
  maxChars: number,
  displayLabel = false,
): boolean {
  return value === undefined
    || (
      typeof value === "string"
      && value.trim().length > 0
      && value.length <= maxChars
      && !hasControlChars(value)
      && (!displayLabel || !A2A_WIRE_LABEL_BRACKET.test(value))
      && maskSensitiveData(value).detections.length === 0
    );
}

function notifyA2AWireObserver<T>(
  callback: ((value: T) => unknown) | undefined,
  value: T,
  observer: string,
): void {
  if (!callback) return;
  try {
    const result = callback(value);
    if (
      result !== null
      && typeof result === "object"
      && "then" in result
      && typeof (result as PromiseLike<unknown>).then === "function"
    ) {
      void Promise.resolve(result).catch(() => {
        log.warn("sub-agent A2A wire observer failed: %s", observer);
      });
    }
  } catch {
    log.warn("sub-agent A2A wire observer failed: %s", observer);
  }
}

function normalizeA2AWireSpawnCallbacks(value: unknown): A2AWireSpawnCallbacks | null {
  if (value === null || typeof value !== "object") return null;
  try {
    const candidate = value as Partial<A2AWireSpawnCallbacks>;
    const onDurablyLinked = candidate.onDurablyLinked;
    const onLinked = candidate.onLinked;
    const onReady = candidate.onReady;
    const onActivity = candidate.onActivity;
    const onError = candidate.onError;
    const onTerminal = candidate.onTerminal;
    if (
      typeof onDurablyLinked !== "function"
      || (onLinked !== undefined && typeof onLinked !== "function")
      || (onReady !== undefined && typeof onReady !== "function")
      || (onActivity !== undefined && typeof onActivity !== "function")
      || (onError !== undefined && typeof onError !== "function")
      || (onTerminal !== undefined && typeof onTerminal !== "function")
    ) {
      return null;
    }
    return {
      onDurablyLinked,
      ...(onLinked
        ? { onLinked: (link) => notifyA2AWireObserver(onLinked, link, "on-linked") }
        : {}),
      ...(onActivity
        ? { onActivity: (update) => notifyA2AWireObserver(onActivity, update, "on-activity") }
        : {}),
      ...(onReady
        ? { onReady: (link) => notifyA2AWireObserver(onReady, link, "on-ready") }
        : {}),
      ...(onError
        ? { onError: (message) => notifyA2AWireObserver(onError, message, "on-error") }
        : {}),
      ...(onTerminal
        ? { onTerminal: (result) => notifyA2AWireObserver(onTerminal, result, "on-terminal") }
        : {}),
    };
  } catch {
    return null;
  }
}
export function isValidA2AWireHostBinding(binding: A2AWireHostBinding): boolean {
  const profileName = binding?.profile?.name;
  const projectRoot = binding?.project?.root;
  return isValidA2AWireHandlerId(binding?.handlerId)
    && typeof profileName === "string"
    && profileName.trim().length > 0
    && profileName.length <= 120
    && !hasControlChars(profileName) && !A2A_WIRE_LABEL_BRACKET.test(profileName)
    && maskSensitiveData(profileName).detections.length === 0
    && typeof binding.profile.body === "string"
    && Array.isArray(binding.profile.sourceTools)
    && binding.profile.sourceTools.every((tool) =>
      typeof tool === "string" && tool.length > 0 && tool.length <= 256)
    && isValidOptionalA2AWireText(binding.profile.model, 256)
    && isValidOptionalA2AWireText(binding.profile.mode, 256)
    && typeof projectRoot === "string"
    && projectRoot.trim().length > 0
    && projectRoot.length <= 2_048
    && !hasControlChars(projectRoot)
    && isValidOptionalA2AWireText(binding.project.name, 120, true);
}

export interface SubAgentRunSnapshot {
  spawnId?: string;
  childSessionId: string;
  title: string;
  status: SubAgentRunStatus;
  taskState: A2AProjectedTaskState;
  pendingApproval?: PendingApprovalSummary;
  startedAt: string;
  updatedAt: string;
  toolCallCount: number;
  turnCount: number;
  entries: ChatEntry[];
  summary?: string;
  error?: string;
  stopReason?: import("./turn/types.js").TurnStopReason;
  suspension?: SubAgentSuspension;
}

/** Only a status read carrying the complete report may retire its mailbox copy; list, handle, and renderer reads never consume it. */
export interface SubAgentRunReadOptions {
  deliversReportToParent?: boolean;
}

export interface PersistedSubAgentTranscriptRequest {
  originSessionId?: string;
  childSessionId: string;
}

export type PersistedSubAgentTranscriptResult =
  | {
      ok: true;
      childSessionId: string;
      messages: SerializedHistoryMessage[];
      title?: string;
      spawnId?: string;
      originToolUseId?: string;
    }
  | { ok: false; error: string };

interface TrackedSubAgentRun {
  spawnId?: string;
  childSessionId: string;
  originSessionId?: string;
  title: string;
  status: SubAgentRunStatus;
  taskState: A2AProjectedTaskState;
  startedAt: string;
  updatedAt: string;
  toolCallCount: number;
  turnCount: number;
  entries: ChatEntry[];
  continuationNotStarted?: true;
  summary?: string;
  error?: string;
  stopReason?: import("./turn/types.js").TurnStopReason;
  suspension?: SubAgentSuspension;
  onlyFileReads?: true;
  abort?: () => void;
  /** Renderer-facing completion observer, held here rather than threaded through the dozen call sites that
   * finalize a run. `finalizeRun` clears it as it fires, which is what makes the terminal frame single-shot. */
  onTerminal?: (result: SubAgentSpawnResult) => void;
  /** The terminal report this run handed to the parent mailbox, once one was accepted. Identified by message
   * id so a mid-run `agent_send` message from the same child is never mistaken for the completion report. */
  terminalReport?: { messageId: string };
  /** Set only when updateRun accepts the actual final result; terminal task state alone can precede summary and error publication. */
  terminalReportPublished?: boolean;
  /** The parent has already read this run's published result; and with it the summary, error, and transcript the completion report carries; through `agent_status`.
   * The queued mailbox copy of that same report is therefore spent, and {@link SubAgentRunner.peekParentMailbox} consumes it instead of injecting it into a later turn. */
  terminalReportObserved?: boolean;
  terminalCommitClaimed?: boolean;
  /** finalizeRun has run for this run: nothing of it is still running. A run not yet finalized (in its turn, waiting on an
   * approval card, or unwinding after an interrupt) is live. */
  finalized?: true;
  cancellationPersistencePending?: boolean;
  initialMetadataFailed?: boolean;
  ephemeralFallbackConsumed?: boolean;
  ephemeralParentDelivery?: {
    parentSessionId: string;
    childSessionId: string;
    childTitle: string;
    messageId: string;
  };
}

interface InFlightResumeAttempt {
  promise?: Promise<SubAgentSpawnResult>;
  run?: TrackedSubAgentRun;
}

type SubAgentSessionMetadata = SessionMetadata;
type A2AWireBoundMetadata = SubAgentSessionMetadata & Required<
  Pick<
    SubAgentSessionMetadata,
    | "subAgentTitle"
    | "sourceTools"
    | "originSessionId"
    | "a2aWireHandlerId"
    | "a2aWireInternalOrigin"
  >
>;

type ChildTransition = Pick<SubAgentSessionMetadata,
  "subAgentSuspensionReason" | "subAgentSuspensionPrompt" | "cumulativeRounds" |
  "budgetResumeCount" | "resumeCount" | "questionAnswerCount" | "chatRoute" | "modelPick"
> & { subAgentTaskState: A2AProjectedTaskState };

class ChildAlreadyCanceled extends Error {}

function childMetadataFailure(error: unknown, fallback: string): string {
  // Parser diagnostics can quote the file. Never pass them to the parent or a callback.
  return error instanceof SessionMetadataCorruptError
    ? "sub-agent session metadata is damaged; the run state could not be saved"
    : (error as Error)?.message ?? fallback;
}

// A child can compact or update its task list while a turn runs. Compare the authority and
// state we acted on, then write only this transition over the latest locked session.
async function persistChildTransition(
  sessions: MemoryManager["sessions"],
  id: string,
  expected: SubAgentSessionMetadata,
  patch: ChildTransition,
): Promise<SubAgentSessionMetadata> {
  const prior = normalizeSessionMetadata({ ...expected });
  await sessions.updateSessionMetadata(id, current => {
    if (current?.sessionKind !== "subagent"
      || current.originSessionId !== prior.originSessionId
      || current.originToolUseId !== prior.originToolUseId
      || current.spawnId !== prior.spawnId
      || current.a2aWireHandlerId !== prior.a2aWireHandlerId
      || current.a2aWireInternalOrigin !== prior.a2aWireInternalOrigin
      || current.subAgentUnattended !== prior.subAgentUnattended
      || current.profileMode !== prior.profileMode || current.profileModel !== prior.profileModel
      || !isDeepStrictEqual(current.sourceTools, prior.sourceTools)) {
      throw new Error("sub-agent binding changed before persistence");
    }
    // The cancellation handler or project removal may already have committed this outcome.
    if (current.subAgentTaskState === A2ATaskState.CANCELED) {
      if (patch.subAgentTaskState === A2ATaskState.CANCELED) return undefined;
      throw new ChildAlreadyCanceled("sub-agent run interrupted");
    }
    // Removal can detach a local child between its last tool and this write.
    // Record the outcome without restoring a root or authorizing another turn.
    const localEndAfterDetach = prior.a2aWireHandlerId === undefined
      && prior.projectRoot !== undefined && current.projectRoot === undefined
      && (isA2ATerminalTaskState(patch.subAgentTaskState) || isResumableSubAgentTaskState(patch.subAgentTaskState));
    if ((current.projectRoot !== prior.projectRoot && !localEndAfterDetach)
      || current.subAgentTaskState !== prior.subAgentTaskState
      || current.subAgentSuspensionReason !== prior.subAgentSuspensionReason
      || current.subAgentSuspensionPrompt !== prior.subAgentSuspensionPrompt
      || current.cumulativeRounds !== prior.cumulativeRounds
      || current.budgetResumeCount !== prior.budgetResumeCount
      || current.questionAnswerCount !== prior.questionAnswerCount
      || current.resumeCount !== prior.resumeCount) {
      throw new Error("sub-agent state changed before persistence");
    }
    // A model selection committed during the turn supersedes the child's earlier route.
    if ("chatRoute" in patch && (!isDeepStrictEqual(current.chatRoute, prior.chatRoute)
      || !isDeepStrictEqual(current.modelPick, prior.modelPick))) {
      return { ...current, ...patch, chatRoute: current.chatRoute, modelPick: current.modelPick };
    }
    return { ...current, ...patch };
  });
  return { ...prior, ...patch };
}

export type ReserveQuestionWaitResult =
  | { ok: true; token: symbol }
  | { ok: false; reason: "question-already-outstanding" };

interface ActiveSubAgentChild {
  lease: symbol;
  childSessionId: string;
  originSessionId?: string;
  claimRound?: SubAgentSpawnInput["claimRound"];
  /** Filesystem-canonical root frozen before any live workspace revocation. */
  wireProjectRoot?: string;
  title: string;
  loop: ConversationLoop;
  questionWait?: {
    token: symbol;
    prompt: string;
    stage?: A2AStagedQuestionDelivery;
  };
  background: boolean;
}

export interface SubAgentRunnerDeps {
  /** Parent's ConversationLoopDeps. We clone but swap toolRegistry to a scoped view. */
  parentDeps: ConversationLoopDeps;
  toolRegistry: ToolRegistry;
  /** Isolated MemoryManager rooted at `~/.ave/subagent/` (via `openFeatureNamespace("subagent")` in boot). Sub-agent runs persist here, NOT to the parent's `~/.ave/sessions/` main-chat store. Reusing the parent MemoryManager is exactly what leaked
   * orphan sub-agent JSONL into the main session list; the child loop is composed with THIS store so its transcript lands in the subagent namespace under an addressable, regex- valid session id. Mirrors the `sideChatMemoryManager` isolation pattern. */
  subAgentMemoryManager: MemoryManager;
  /** Optional until boot wiring is constructed; all absent-bus delivery fails closed. */
  messageBus?: A2ASubAgentMessageBus;
  /** Child-to-parent and sibling A2A message bus. */
  agentMessageBus?: A2AAgentMessageBus;
  /** Durable parent-to-child directive queue. Optional for the same reason `agentMessageBus` is; boot wires it, and every
   * caller without it fails closed (`mailbox-unavailable`) instead of delivering a directive nothing could make durable. */
  parentDirectiveMailbox?: ParentDirectiveMailbox;
  /** The item ids the work board holds (listed, or as rows that do not validate), read once per call. A work-board stage session
   * (origin `work-board:<id>`) whose item the board no longer holds, and that no live run owns, is deleted. Absent where no board
   * is wired: stages are then deleted only on an explicit item delete. A read that throws keeps every stage. */
  workBoardItemIds?: () => Promise<ReadonlySet<number>>;
}

// The host chooses one round budget: explicit caller override, configured budget, then default.
// The child honors it; models cannot choose their own budget.
const MAX_TURNS_DEFAULT = SUBAGENT_MAX_ROUNDS_DEFAULT;

/** Normalize a resolved round budget. Type sanity only; a non-finite or sub-minimum value cannot be run, but there is NO upper
 * clamp: an absolute ceiling above the configured budget can only surface as an agent that stops mid-task with partial work. */
function normalizeRoundBudget(requested: number): number {
  return Number.isFinite(requested)
    ? Math.max(SUBAGENT_MAX_ROUNDS_MIN, Math.floor(requested))
    : MAX_TURNS_DEFAULT;
}
export const MAX_STAGE_SUB_AGENTS = 3;
const STAGE_SUB_AGENT_TOOLS = ["agent_spawn", "agent_status", "agent_interrupt"] as const;

/** Only opted-in stage loops can control their own descendants. */
const SUB_AGENT_TOOL_BLOCKLIST = new Set<string>([
  STAGE_REQUEST_OUTPUT_TOOL,
  STAGE_REPORT_FAILURE_TOOL,
  ...STAGE_SUB_AGENT_TOOLS,
  // Parent-only: `agent_guide` addresses the caller's OWN children, and a sub-agent has none. Its execute() already refuses a
  // non-root caller; the blocklist keeps it out of the child's registry so the refusal is never a tool the child can see and try.
  "agent_guide",
  "memory_write",
  // Changing the parent's memory is not a child's job (a sub-agent turn is never keyboard-attributed); reads stay available.
  "memory_delete",
]);
/** What a job from another computer may use: tools whose reads the host can hold to its folder, and the web. Everything else, extensions
 * and MCP servers included, reads by its own rules, or belongs to this computer's settings, memory, conversations and screen. */
const OWN_COMPUTER_JOB_TOOLS = new Set<string>([
  "read_file", "read_document", "view_image", "list_files", "glob_files", "grep_files",
  "write_file", "edit_file", "multi_edit", "apply_patch", "copy_path", "move_file", "delete_file", "extract_archive",
  "bash", "powershell", "bash_output", "bash_kill", "web_search", "web_fetch", "session_tasks", TOOL_SEARCH_TOOL_NAME, CALL_TOOL_NAME,
]);

/** Refuse before running a turn when resume count or cumulative rounds reach their ceiling; repeated resumes must not bypass the per-turn budget. */
const MAX_RESUMES = 3;
const CUMULATIVE_ROUNDS_BUDGET_MULTIPLIER = 4;
const MAX_TRACKED_RUNS = 100;
/** Minimum spacing between activity emissions driven by reasoning and text deltas. Every emission serializes the WHOLE child transcript over IPC, and reasoning deltas arrive at token rate; forwarding one per delta would send
 * the entire snapshot hundreds of times per round for text the user reads as a spinner. ~100ms is below the threshold at which streaming stops looking continuous while cutting the emission count by orders of magnitude. */
const STREAM_EMIT_INTERVAL_MS = 100;

/** Rate-limit `emit` to one call per `intervalMs`, leading and trailing. Leading, so the panel reacts to the first delta at once rather than after a blank interval. Trailing, so the last delta before a pause is never the one dropped; a coalescer
 * without it leaves the visible thought truncated whenever the model stops mid-interval. `cancel()` drops a pending trailing call, which round boundaries use so their own unthrottled emission is the final word rather than racing a stale snapshot behind it. */
function createCoalescedEmitter(
  emit: () => void,
  intervalMs: number,
): { schedule: () => void; cancel: () => void } {
  let lastEmitMs = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fire = () => {
    timer = undefined;
    lastEmitMs = Date.now();
    emit();
  };
  return {
    schedule: () => {
      if (timer !== undefined) return;
      const waited = Date.now() - lastEmitMs;
      if (waited >= intervalMs) {
        fire();
        return;
      }
      timer = setTimeout(fire, intervalMs - waited);
      // The child loop keeps the process alive on its own; this timer must not be what holds it open if the run ends between deltas.
      timer.unref?.();
    },
    cancel: () => {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
const QUESTION_SUSPENSION_PROMPT_FALLBACK =
  "Answer the sub-agent question to continue.";
const BUDGET_SUSPENSION_PROMPT =
  "Send any message to continue, or treat the partial result as done.";

const PROVIDER_SUSPENSION_PROMPT =
  "The model service failed in passing. The sub-agent's history and finished tool calls are saved. Say what is left to do, and it goes on from there.";

function createBudgetSuspension(resumeId: string): SubAgentSuspension {
  return {
    reason: "budget",
    prompt: BUDGET_SUSPENSION_PROMPT,
    resumeId,
  };
}

function normalizeSuspensionPrompt(prompt: string | undefined, fallback: string): string {
  const masked = maskSubAgentText(prompt ?? "").trim();
  return (masked || fallback).slice(0, GUIDE_MAX_CHARS);
}

function createQuestionSuspension(
  resumeId: string,
  inputRequired: TurnInputRequired,
): SubAgentSuspension {
  return {
    reason: "question",
    prompt: normalizeSuspensionPrompt(
      inputRequired.prompt,
      QUESTION_SUSPENSION_PROMPT_FALLBACK,
    ),
    resumeId,
  };
}

function normalizeResultSuspension(result: SubAgentSpawnResult): void {
  const suspension = result.suspension;
  if (!suspension) return;
  result.suspension = {
    ...suspension,
    prompt: normalizeSuspensionPrompt(
      suspension.prompt,
      suspension.reason === "question"
        ? QUESTION_SUSPENSION_PROMPT_FALLBACK
        : suspension.reason === "provider" ? PROVIDER_SUSPENSION_PROMPT : BUDGET_SUSPENSION_PROMPT,
    ),
  };
}

function isSuccessfulSubAgentStopReason(
  stopReason: TurnStopReason | undefined,
  inputRequired: TurnInputRequired | undefined,
): boolean {
  return stopReason === "end_turn"
    || stopReason === "round-cap"
    || (stopReason === "input-required" && inputRequired?.reason === "question");
}

/** A concluded segment consumes its injected directive even on round cap; failed or interrupted turns do not acknowledge delivery.
 * Terminal-session cleanup separately discards remaining directives. */
function resumeSegmentConsumedGuidance(result: SubAgentSpawnResult): boolean {
  if (!result.ok) return false;
  return result.stopReason === "end_turn"
    || result.stopReason === "input-required"
    // ok + round-cap always carries the budget suspension built above; the suspension is asserted rather than assumed so a future stop reason cannot quietly inherit this branch.
    || (result.stopReason === "round-cap" && result.suspension?.reason === "budget");
}

function subAgentStopFailureReason(
  stopReason: TurnStopReason | undefined,
  text: string,
  operation: "run" | "resume",
): string {
  if (stopReason === "interrupted") return "sub-agent run interrupted";
  return text.trim() || `sub-agent ${operation} stopped with ${stopReason ?? "unknown-stop"}`;
}

/** Use sub-<hashed-origin>-<uuid> so IDs pass validation, stay outside main-session filters, and avoid exposing parent-ID prefixes.
 * Hash the empty string for originless children to retain the same shape. */
function buildChildSessionId(originSessionId?: string): string {
  return createNamespacedSessionId("sub", originSessionTag(originSessionId ?? ""));
}

function originSessionTag(originSessionId: string): string {
  return sha256Hex(originSessionId).slice(0, 8);
}

/** What a sub-agent's session file keeps of its model, so that a continued one stays on it. */
const routeToKeep = (child: ConversationLoop) => ({ chatRoute: child.nextConversationRoute, modelPick: child.modelPick });

const modelOf = (child: ConversationLoop): SubAgentModel => ({
  name: conversationModelOverride(child) ?? chatRouteModelName(child.deps.settingsService, child.conversationRoute),
  ...(child.modelPick ? { pick: child.modelPick } : {}),
});

/** Resolve model overrides against the active provider; null retains its model and explicit IDs need catalog support.
 * Subscription candidates require independent main-owned live-catalog validation before transport. */
export function resolveSubAgentModel(
  profileModel: string | undefined,
  activeVendor: string,
  subscriptionRuntime: SubscriptionChatRuntimeSelection | undefined,
  liveModels: readonly string[],
): string | null {
  const trimmed = profileModel?.trim();
  if (!trimmed) return null;

  if (subscriptionRuntime) {
    if (subscriptionRuntime.provider !== "codex") return null;
    if (isModelComplexityLevel(trimmed)) {
      log.warn(
        "sub-agent: parent-model fallback used — Codex subscription has no static complexity mapping for '%s'",
        trimmed,
      );
      return null;
    }
    if (
      trimmed.length > MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH
      || /[\u0000-\u001f\u007f]/.test(trimmed)
    ) {
      log.warn(
        "sub-agent: parent-model fallback used — invalid Codex subscription model candidate",
      );
      return null;
    }
    // The selectable Codex catalog is subscription-scoped and live in main, so never validate this candidate against the inactive API-key vendor.
    return trimmed;
  }

  if (isModelComplexityLevel(trimmed)) {
    if (!isLLMVendor(activeVendor)) return null;
    const resolved = resolveModelForComplexity(activeVendor, trimmed);
    if (resolved === null) {
      log.warn(
        "sub-agent: parent-model fallback used — vendor '%s' has no '%s' tier in MODEL_COMPLEXITY_MAP",
        activeVendor,
        trimmed,
      );
    }
    return resolved;
  }

  // Explicit vendor-specific model ID. Use it only when the active vendor can actually serve it; an unavailable ID resolves to null
  // (parent-model fallback, logged) rather than reaching the provider and hard-failing the child with a non-retryable model-not-found.
  if (isModelAvailableForVendor(activeVendor, trimmed, liveModels)) {
    return trimmed;
  }
  log.warn(
    "sub-agent: parent-model fallback used — model '%s' is not a selectable option for vendor '%s'",
    trimmed,
    activeVendor,
  );
  return null;
}

/** Build the mode preamble prepended to a sub-agent's instructions: - working-posture line (mode.reasoningHint) - auto-skill RECOMMENDATION (not a force-load: the model decides and calls
 * `skill_load`, so its rules and the card of an MCP server's skill hold). Returns "" for the default/inert mode so the profile body is unchanged. */
export function buildModePreamble(config: AgentModeConfig): string {
  const parts: string[] = [];
  if (config.reasoningHint) {
    parts.push(
      `<ave-agent-mode-posture>\n${config.reasoningHint}\n</ave-agent-mode-posture>`,
    );
  }
  if (config.autoSkills.length > 0) {
    parts.push(
      [
        "<ave-agent-mode-skills>",
        t("be_subagentRunner.modeSkillsRecommendation", { skills: config.autoSkills.join(", ") }),
        t("be_subagentRunner.modeSkillsLoadHint"),
        "</ave-agent-mode-skills>",
      ].join("\n"),
    );
  }
  return parts.join("\n\n");
}

/** Longest spawn-task summary attached to a child's approval asks. The parent's instructions can be pages long; the adjudicating side turn needs
 * enough of them to recognise what it asked for, not all of them. Truncation only makes the parent less certain, and an uncertain parent escalates. */
const MAX_SPAWN_TASK_SUMMARY_CHARS = 600;
/** Split of that budget when the task is longer; see {@link boundSpawnTaskSummary}. */
const SPAWN_TASK_SUMMARY_HEAD_CHARS = 400;
const SPAWN_TASK_SUMMARY_TAIL_CHARS = 200;

/** What the gate needs to route a child's ask to the parent that spawned it. */
interface SubAgentApprovalProvenance {
  childSessionId: string;
  originSessionId: string;
  /** The parent-authored task, masked and truncated by the host. */
  spawnTaskSummary: string;
  /** Whether the host started this run in the background; nobody is watching its turn, so an approval it
   * raises would paint a dock for no one. The host's own execution posture, never anything the child model says. */
  background: boolean;
}

/** Build the provenance an approval ask carries, when this run has a parent that could answer for it. `null` for the two cases where it could not. A run with no origin session has no parent conversation to attribute the answer to. And a run spawned or resumed over the A2A wire has a
 * REMOTE agent behind it: its "task" is text a remote controller wrote, its origin is a synthetic host-minted id rather than a conversation, and asking a model to judge a call against remote-authored framing is the shape this feature exists to keep away from. Those asks stay with the user. */
function buildSubAgentApprovalProvenance(input: {
  childSessionId: string;
  originSessionId: string | undefined;
  /** The parent's OWN words. Absent means no caller vouched for any. */
  task: string | undefined;
  wireBound: boolean;
  /** Host execution posture of the run; decides where a tier-3 ask goes. */
  background: boolean;
}): SubAgentApprovalProvenance | null {
  if (input.wireBound) return null;
  // A conversation id, not merely a truthy string. Host-orchestrated runs label their origin with things like `work-board:<item>`, which names a work item rather than a conversation: there is no parent turn behind it to answer
  // for the call, and the work-board's own prompt promises the user that each tool call is theirs to approve. `isValidSessionId` is the existing definition of "an actual session", so this stays true as new host callers appear.
  if (!input.originSessionId || !isValidSessionId(input.originSessionId)) {
    return null;
  }
  if (!input.task) return null;
  const spawnTaskSummary = boundSpawnTaskSummary(maskSubAgentText(input.task).trim());
  if (!spawnTaskSummary) return null;
  return {
    childSessionId: input.childSessionId,
    originSessionId: input.originSessionId,
    spawnTaskSummary,
    background: input.background,
  };
}

/** Bound a task summary without cutting its end off. A plain head slice is not a neutral shortening of an instruction: the constraints are usually at the END ("...and do not touch anything
 * outside docs/"), so head-truncation reliably deletes the half that would make a call out of scope. Keeping both ends costs a few characters and preserves the part a judgement actually turns on. */
function boundSpawnTaskSummary(masked: string): string {
  if (masked.length <= MAX_SPAWN_TASK_SUMMARY_CHARS) return masked;
  const head = masked.slice(0, SPAWN_TASK_SUMMARY_HEAD_CHARS).trim();
  const tail = masked.slice(-SPAWN_TASK_SUMMARY_TAIL_CHARS).trim();
  return `${head}\n…\n${tail}`;
}

/** Both halves of the provenance policy, exposed for the suite that pins it. The policy is a security boundary; who may state which run is
 * asking, and which runs have no parent that may answer for them; and testing it through a full spawn would test the scaffolding instead of the rule. */
export const buildSubAgentApprovalProvenanceForTest =
  buildSubAgentApprovalProvenance;

/** Label child approvals and attach host-only run identity and eligibility from tracked state.
 * Eligibility is necessary, never sufficient; the gate rechecks its own conditions and retains integrity and permission checks. */
export function makeSubAgentApprovalAdapter<T extends ApprovalPort & PendingAnswerBinding["gate"]>(
  base: T,
  title: string,
  provenance: SubAgentApprovalProvenance | null,
): T {
  // We expose the same interface ConversationLoop / ToolExecutor uses via duck-typing; only `requestAndWait` is actually called from
  // the tool executor, plus `policy` / `setPolicy` from IPC bridge. The wrapper forwards everything else to the original instance.
  const wrapper = Object.create(base) as T;
  wrapper.requestAndWait = function wrappedRequestAndWait(
    req: ApprovalRequestInput,
  ): Promise<ApprovalDecision> {
    const labeledReason = `[Sub-Agent: ${title}] ${req.reason}`;
    // Dropped before the spread, not overwritten after it. Overwriting only covers the runs that HAVE provenance; the runs that deliberately have none; a remote wire
    // run, a host-orchestrated one; are exactly the ones a forged field would smuggle into tier 2, and the gate's only entry condition is that the field is present.
    const { childProvenance: _callerSupplied, ...safeReq } = req;
    const forwarded: ApprovalRequestInput = {
      ...safeReq,
      // Child provenance makes the gate require explicit consent. A regular host-shell ask
      // must carry the matching one-shot choices while retaining its exact native binding.
      ...(provenance !== null && safeReq.answerSessionId === undefined && safeReq.hostShellExecutionPermitBinding !== undefined &&
        !safeReq.forceExplicit && safeReq.allowedChoices === undefined
        ? { forceExplicit: true, allowedChoices: ["allow-once", "deny-once"] as const, durableApprovalRecordAllowed: false }
        : {}),
      reason: labeledReason,
      ...(provenance === null
        ? {}
        : {
            childProvenance: {
              childSessionId: provenance.childSessionId,
              childTitle: title,
              originSessionId: provenance.originSessionId,
              spawnTaskSummary: provenance.spawnTaskSummary,
              background: provenance.background,
            },
          }),
    };
    return base.requestAndWait(forwardPendingAnswerRequest(req, wrapper, forwarded, base));
  };
  return wrapper;
}

function isGenericMessage(value: unknown): value is GenericMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const message = value as Record<string, unknown>;
  if (message.role === "user") {
    return typeof message.content === "string" || Array.isArray(message.content);
  }
  if (message.role === "assistant") {
    return typeof message.content === "string";
  }
  if (message.role === "tool_result") {
    return typeof message.content === "string" && typeof message.toolUseId === "string";
  }
  return false;
}

function hideUnhydratedToolResultStub(message: GenericMessage): GenericMessage {
  if (
    message.role === "tool_result" &&
    typeof message.content === "string" &&
    isToolResultStubContent(message.content)
  ) {
    return { ...message, content: "" };
  }
  return message;
}

export class SubAgentRunner {
  constructor(private readonly deps: SubAgentRunnerDeps) {}

  /** Allow newly-created child sessions to bind to a root registered again. */
  allowProjectRoot(root: string): void {
    this.deps.subAgentMemoryManager.sessions.allowProjectRoot(root);
  }

  /** The removal preview's count of sub-agent conversations `detachSessionsFromProject` would detach now. */
  countSessionsInProject(root: string): number {
    return this.deps.subAgentMemoryManager.sessions.countSessionsInProject(root);
  }

  /** Detach the removed project from the isolated sub-agent session store while preserving transcripts. Once that durable boundary commits, cancel every
   * matching live wire child before returning so the workspace coordinator's later settings write cannot leave a removed project executing in between. */
  async detachSessionsFromProject(root: string): Promise<number> {
    const detached = await this.deps.subAgentMemoryManager.sessions.detachSessionsFromProject(root);
    if (process.platform !== "win32") {
      let canonicalRoot: string;
      try {
        canonicalRoot = canonicalizePathForMatch(root);
      } catch {
        return detached;
      }
      this.cancelActiveWireChildrenForWorkspaceRoot(canonicalRoot);
      return detached;
    }
    const cancellations = withLocalityDecision(() => {
      const canonicalRoot = canonicalizePathForMatch(root);
      return [...this.activeChildren.values()].filter((child) => this.wireChildCancelledByWorkspaceRoot(child, canonicalRoot));
    });
    const errors = this.cancelActiveWireChildren(cancellations);
    if (errors.length > 0) throw new AggregateError(errors, "Sub-agent wire cancellation failed");
    return detached;
  }

  /** A wire child bound to the removed project whose run has not finished: removal cancels it. */
  private wireChildCancelledByWorkspaceRoot(child: ActiveSubAgentChild, canonicalRoot: string): boolean {
    if (!child.wireProjectRoot || !projectRootEquals(child.wireProjectRoot, canonicalRoot)) return false;
    const trackedRun = this.inFlight.get(child.childSessionId)?.run
      ?? this.trackedRuns.get(child.childSessionId);
    return !(trackedRun && (trackedRun.terminalCommitClaimed || isA2ATerminalTaskState(trackedRun.taskState)));
  }

  /**
   * The removal preview: the children whose work `revokeWorkspaceRoot` would stop, by the same two tests: a wire child of the
   * removed project is cancelled, and any child loop is asked the test its revocation aborts by.
   */
  countTurnsAbortedByWorkspaceRootRemoval(root: string, options?: WorkspaceRootRevocationOptions): number {
    if (process.platform !== "win32") {
      let canonicalRoot: string;
      try {
        canonicalRoot = canonicalizePathForMatch(root);
      } catch {
        return 0;
      }
      let count = 0;
      for (const child of this.activeChildren.values()) {
        // Cancelling a tracked run stops it; without one the cancel aborts the loop's turn, which stops something only if running.
        const running = Boolean(this.inFlight.get(child.childSessionId)?.run ?? this.trackedRuns.get(child.childSessionId))
          || child.loop.hasActiveTurn();
        if ((running && this.wireChildCancelledByWorkspaceRoot(child, canonicalRoot))
          || child.loop.wouldWorkspaceRootRemovalAbortTurn(canonicalRoot, options)) count += 1;
      }
      return count;
    }
    return withLocalityDecision(() => {
      const canonicalRoot = canonicalizePathForMatch(root);
      let count = 0;
      for (const child of this.activeChildren.values()) {
        // Cancelling a tracked run stops it; otherwise only a running loop can be stopped.
        const running = Boolean(this.inFlight.get(child.childSessionId)?.run ?? this.trackedRuns.get(child.childSessionId))
          || child.loop.hasActiveTurn();
        if ((running && this.wireChildCancelledByWorkspaceRoot(child, canonicalRoot))
          || child.loop.wouldWorkspaceRootRemovalAbortTurn(canonicalRoot, options)) count += 1;
      }
      return count;
    });
  }

  private cancelActiveWireChild(child: ActiveSubAgentChild): void {
    const trackedRun = this.inFlight.get(child.childSessionId)?.run
      ?? this.trackedRuns.get(child.childSessionId);
    if (trackedRun?.abort) trackedRun.abort();
    else child.loop.abortCurrentTurn();
    if (!trackedRun) return;
    delete trackedRun.abort;
    this.updateRun(trackedRun, {
      taskState: A2ATaskState.CANCELED,
      stopReason: "interrupted",
      suspension: undefined,
    });
  }

  private cancelActiveWireChildrenForWorkspaceRoot(canonicalRoot: string): unknown[] {
    return this.cancelActiveWireChildren([...this.activeChildren.values()], canonicalRoot);
  }

  private cancelActiveWireChildren(children: readonly ActiveSubAgentChild[], canonicalRoot?: string): unknown[] {
    const errors: unknown[] = [];
    for (const child of children) {
      try {
        if (canonicalRoot === undefined || this.wireChildCancelledByWorkspaceRoot(child, canonicalRoot)) {
          this.cancelActiveWireChild(child);
        }
      } catch (error: unknown) {
        errors.push(error);
        log.warn(
          {
            childSessionId: child.childSessionId,
            errorName: error instanceof Error ? error.name : "UnknownError",
          },
          "sub-agent wire task cancellation during workspace removal failed",
        );
      }
    }
    return errors;
  }

  /** Remove a workspace root from every child loop that is live right now. Iterate a snapshot and isolate failures so one child cannot prevent the
   * remaining scopes from shrinking. Once every child has been attempted, surface an aggregate failure so the workspace removal intent stays pending. */
  revokeWorkspaceRoot(
    root: string,
    options?: WorkspaceRootRevocationOptions,
  ): {
    activeChildrenVisited: number;
    liveScopesRevoked: number;
  } {
    if (process.platform !== "win32") {
      let canonicalRoot: string;
      try {
        canonicalRoot = canonicalizePathForMatch(root);
      } catch {
        return { activeChildrenVisited: 0, liveScopesRevoked: 0 };
      }

      const errors = this.cancelActiveWireChildrenForWorkspaceRoot(canonicalRoot);
      let activeChildrenVisited = 0;
      let liveScopesRevoked = 0;
      for (const child of [...this.activeChildren.values()]) {
        activeChildrenVisited += 1;
        try {
          const result = child.loop.revokeWorkspaceRoot(canonicalRoot, options);
          liveScopesRevoked += result.sessionDirectoriesRemoved + result.turnDirectoriesRemoved;
        } catch (error: unknown) {
          errors.push(error);
          log.warn(
            {
              childSessionId: child.childSessionId,
              errorName: error instanceof Error ? error.name : "UnknownError",
            },
            "sub-agent workspace scope revocation failed",
          );
        }
      }
      if (errors.length > 0) {
        throw Object.assign(
          new AggregateError(errors, "sub-agent-workspace-root-revoke-failed"),
          { code: "SUBAGENT_WORKSPACE_ROOT_REVOKE_FAILED" },
        );
      }
      return { activeChildrenVisited, liveScopesRevoked };
    }
    const plan = withLocalityDecision(() => {
      let canonicalRoot: string;
      try {
        canonicalRoot = canonicalizePathForMatch(root);
      } catch (error) {
        rethrowLocalityFailure(error);
        return undefined;
      }
      const children = [...this.activeChildren.values()];
      const cancellations = children.filter((child) => this.wireChildCancelledByWorkspaceRoot(child, canonicalRoot));
      const errors: unknown[] = [];
      const changes = children.flatMap((child) => {
        try {
          return [{ child, apply: child.loop.planWorkspaceRootRevocation(canonicalRoot, options) }];
        } catch (error) {
          rethrowLocalityFailure(error);
          errors.push(error);
          return [];
        }
      });
      return { cancellations, changes, errors, activeChildrenVisited: children.length };
    });
    if (!plan) return { activeChildrenVisited: 0, liveScopesRevoked: 0 };
    const errors = [...this.cancelActiveWireChildren(plan.cancellations), ...plan.errors];
    let liveScopesRevoked = 0;
    for (const { child, apply } of plan.changes) {
      try {
        const result = apply();
        liveScopesRevoked += result.sessionDirectoriesRemoved + result.turnDirectoriesRemoved;
      } catch (error: unknown) {
        errors.push(error);
        log.warn(
          {
            childSessionId: child.childSessionId,
            errorName: error instanceof Error ? error.name : "UnknownError",
          },
          "sub-agent workspace scope revocation failed",
        );
      }
    }
    if (errors.length > 0) {
      throw Object.assign(
        new AggregateError(errors, "sub-agent-workspace-root-revoke-failed"),
        { code: "SUBAGENT_WORKSPACE_ROOT_REVOKE_FAILED" },
      );
    }
    return { activeChildrenVisited: plan.activeChildrenVisited, liveScopesRevoked };
  }


  async deliverToParent(
    input: DeliverToParentInput,
    options?: {
      /** This message IS the run's completion report; the same content `agent_status` hands back once the run is terminal. Recording which
       * message that was is what lets a report the parent already read be consumed instead of replayed as a steering row on the next turn. */
      terminalReport?: boolean;
    },
  ): Promise<DeliverToParentResult> {
    const bus = this.deps.messageBus;
    if (!bus) {
      log.warn(
        { parentSessionId: input.parentSessionId, childSessionId: input.childSessionId },
        "a2a message dropped: message bus unavailable",
      );
      return {
        ok: false,
        disposition: "dropped",
        reason: "message-bus-unavailable",
      };
    }

    const fallbackCreated = this.prepareEphemeralParentDelivery(input);
    try {
      const result = await bus.deliverToParent(input);
      if (options?.terminalReport === true && result.ok) {
        const run = this.trackedRuns.get(input.childSessionId);
        if (
          run !== undefined
          && run.childSessionId === input.childSessionId
          && run.originSessionId === input.parentSessionId
        ) {
          run.terminalReport = { messageId: result.messageId };
        }
      }
      if (!result.ok && fallbackCreated) {
        this.releaseEphemeralParentDelivery(
          input.parentSessionId,
          input.childSessionId,
          input.message.messageId,
          false,
        );
      }
      return result;
    } catch (err) {
      if (fallbackCreated) {
        this.releaseEphemeralParentDelivery(
          input.parentSessionId,
          input.childSessionId,
          input.message.messageId,
          false,
        );
      }
      throw err;
    }
  }

  /** Whether every one of these mailbox entries is the report of a helper that took in nothing but files. Not known after a restart. */
  holdsOnlyFileReads(entryIds: readonly string[]): boolean {
    return this.deps.messageBus?.holdsOnlyFileReads(entryIds) === true;
  }

  /** Retire a durable mailbox report only when the parent has read that run's published completion; polling and delivery must remain single-shot. */
  async peekParentMailbox(parentSessionId: string): Promise<ParentMailboxEntry[]> {
    const bus = this.deps.messageBus;
    if (!bus) return [];
    const entries = await bus.peekParentMailbox(parentSessionId);
    const alreadyRead = entries.filter(
      (entry) => this.isTerminalReportAlreadyRead(parentSessionId, entry),
    );
    if (alreadyRead.length === 0) return entries;
    const consumedIds = new Set(alreadyRead.map((entry) => entry.id));
    try {
      await bus.acknowledgeParentMailbox(parentSessionId, [...consumedIds]);
    } catch (err) {
      // Withholding the second delivery is unconditional; that decision is already made above and this failure does not revisit it. What the failure costs is DURABILITY of that decision: the read mark lives on the tracked run, which is process-local and evictable by `pruneTrackedRuns`, while the entry it retires is on disk. So the retry on the next peek is
      // the only thing standing between a failed acknowledgement and the report reappearing after a restart. Persisting the mark onto the entry instead was considered and rejected: it is the same mailbox write that just failed, so it buys no durability the retry does not, and it would leave a second definition of "consumed" to keep in step with the first.
      log.warn(
        { parentSessionId, errorName: err instanceof Error ? err.name : "UnknownError" },
        "sub-agent completion mailbox acknowledgement failed for an already-read report",
      );
    }
    return entries.filter((entry) => !consumedIds.has(entry.id));
  }

  private isTerminalReportAlreadyRead(
    parentSessionId: string,
    entry: ParentMailboxEntry,
  ): boolean {
    const run = this.trackedRuns.get(entry.childSessionId);
    return run !== undefined
      && run.originSessionId === parentSessionId
      && run.childSessionId === entry.childSessionId
      && run.terminalReportObserved === true
      && run.terminalReport?.messageId === entry.message.messageId;
  }

  async acknowledgeParentMailbox(
    parentSessionId: string,
    ids: readonly string[],
  ): Promise<number> {
    const bus = this.deps.messageBus;
    return bus ? await bus.acknowledgeParentMailbox(parentSessionId, ids) : 0;
  }

  setParentWakeHandler(handler: ParentWakeHandler | null): void {
    this.deps.messageBus?.setWakeHandler(handler);
  }

  /** Resolve a host-minted child address from persisted metadata. The bus checks parentSessionId equality and audits cross-origin drops before delivery. */
  async resolveSubAgentAddress(
    parentSessionId: string,
    childSessionId: string,
    messageId: string,
  ): Promise<ResolvedSubAgentAddress | null> {
    if (!isValidSessionId(childSessionId)) return null;
    const read = this.deps.subAgentMemoryManager.sessions.readSessionMetadataStrict(childSessionId);
    if ("failure" in read) {
      // A present-but-invalid/unreadable file is never treated as missing.
      if (read.failure !== "missing") return null;
      const run = this.trackedRuns.get(childSessionId);
      const fallback = run?.ephemeralParentDelivery;
      if (
        !run
        || !run.initialMetadataFailed
      || run.ephemeralFallbackConsumed === true
        || run.childSessionId !== childSessionId
        || run.originSessionId !== parentSessionId
        || run.title.length === 0
        || !fallback
        || fallback.parentSessionId !== parentSessionId
        || fallback.childSessionId !== childSessionId
        || fallback.messageId !== messageId
      ) {
        return null;
      }
      return {
        parentSessionId: fallback.parentSessionId,
        childSessionId: fallback.childSessionId,
        childTitle: fallback.childTitle,
        ephemeralMessageId: fallback.messageId,
      };
    }
    const meta = read.metadata;
    if (
      meta.sessionKind !== "subagent"
      || !meta.originSessionId
      || !meta.subAgentTitle
    ) {
      return null;
    }
    if (meta.originSessionId !== parentSessionId) {
      log.warn(
        { parentSessionId, childSessionId },
        "a2a address resolution observed a cross-origin child",
      );
    }
    return {
      parentSessionId: meta.originSessionId,
      childSessionId,
      childTitle: meta.subAgentTitle,
    };
  }

  releaseEphemeralParentDelivery(
    parentSessionId: string,
    childSessionId: string,
    messageId: string,
    consume = true,
  ): void {
    const run = this.trackedRuns.get(childSessionId);
    const fallback = run?.ephemeralParentDelivery;
    if (
      !run
      || !fallback
      || fallback.parentSessionId !== parentSessionId
      || fallback.childSessionId !== childSessionId
      || fallback.messageId !== messageId
    ) {
      return;
    }
    delete run.ephemeralParentDelivery;
    if (consume) run.ephemeralFallbackConsumed = true;
    this.pruneTrackedRuns();
  }

  private prepareEphemeralParentDelivery(input: DeliverToParentInput): boolean {
    const run = this.trackedRuns.get(input.childSessionId);
    if (
      !run
      || !run.initialMetadataFailed
      || run.ephemeralFallbackConsumed === true
      || run.originSessionId !== input.parentSessionId
      || run.childSessionId !== input.childSessionId
      || !isA2ATerminalTaskState(run.taskState)
      || input.message.role !== A2A_ROLE_AGENT
      || input.message.contextId !== input.parentSessionId
      || input.message.taskId !== input.childSessionId
      || input.message.metadata?.taskState !== run.taskState
    ) {
      return false;
    }
    if (run.ephemeralParentDelivery) {
      return false;
    }
    run.ephemeralParentDelivery = {
      parentSessionId: input.parentSessionId,
      childSessionId: input.childSessionId,
      childTitle: run.title,
      messageId: input.message.messageId,
    };
    return true;
  }

  /** Reject duplicate local resumes before preparation. The locked transition also checks the persisted state before running. */
  private readonly inFlight = new Map<string, InFlightResumeAttempt>();
  private readonly trackedRuns = new Map<string, TrackedSubAgentRun>();
  /** Snapshots whose report holds nothing but what files gave; see {@link SubAgentSpawnResult.onlyFileReads}. Kept off the snapshot, which the model reads. */
  private readonly fileReadReports = new WeakSet<SubAgentRunSnapshot>();

  private readonly activeChildren = new Map<string, ActiveSubAgentChild>();
  private readonly stageSubAgentScopes = new Map<string, StageSubAgentScope>();

  /** A sub-agent or a work-board stage is running a turn. */
  hasRunningChild(): boolean {
    return [...this.activeChildren.values()].some((child) => child.loop.hasActiveTurn());
  }

  /** The conversation that spawned a running child, while it runs; the session whose scope the child
   * inherits (terminal_read reads the parent's window). Undefined for a session that is not a live child. */
  liveOriginSessionId(childSessionId: string): string | undefined {
    return this.activeChildren.get(childSessionId)?.originSessionId;
  }

  /** Host-recorded spawn ownership, including children restored after restart. */
  resolveOriginSessionId(childSessionId: string): string | undefined {
    if (!isValidSessionId(childSessionId)) return undefined;
    const liveOrigin = this.liveOriginSessionId(childSessionId);
    if (liveOrigin !== undefined) return liveOrigin;
    const metadata = metadataIfReadable(this.deps.subAgentMemoryManager.sessions.readSessionMetadataStrict(childSessionId));
    return metadata?.sessionKind === "subagent" ? metadata.originSessionId : undefined;
  }

  private hasActiveChild(originSessionId: string): boolean {
    for (const child of this.activeChildren.values()) {
      if (child.originSessionId === originSessionId) return true;
    }
    for (const run of this.uniqueTrackedRuns()) {
      if (run.originSessionId === originSessionId && !isA2ATerminalTaskState(run.taskState)) return true;
    }
    return false;
  }

  private *persistedActiveOrigins(): Generator<string> {
    const persisted = this.deps.subAgentMemoryManager.sessions.listSessions({
      kind: "subagent",
      limit: MAX_TRACKED_RUNS,
    });
    for (const session of persisted) {
      const meta = metadataIfReadable(this.deps.subAgentMemoryManager.sessions.readSessionMetadataStrict(session.id));
      if (meta?.sessionKind === "subagent" && meta.originSessionId
        && !isA2ATerminalTaskState(meta.subAgentTaskState ?? A2ATaskState.SUBMITTED)) {
        yield meta.originSessionId;
      }
    }
  }

  isSubAgentOriginActive(originSessionId: string): boolean {
    if (!originSessionId) return false;
    if (this.hasActiveChild(originSessionId)) return true;
    for (const active of this.persistedActiveOrigins()) {
      if (active === originSessionId) return true;
    }
    return false;
  }

  /** Share one lazy scan across a single tree allocation. A cached hit may protect a tree,
   * but an older scan's absence must never authorize eviction after a child resumed. */
  createOriginActivityResolver(): (originSessionId: string) => boolean {
    const active = new Set<string>();
    let scan: Generator<string> | undefined;
    return (originSessionId) => {
      if (!originSessionId) return false;
      if (this.hasActiveChild(originSessionId) || active.has(originSessionId)) return true;
      const first = !scan;
      scan ??= this.persistedActiveOrigins();
      for (let row = scan.next(); !row.done; row = scan.next()) {
        active.add(row.value);
        if (row.value === originSessionId) return true;
      }
      return !first && this.isSubAgentOriginActive(originSessionId);
    };
  }
  async resolveSubAgentSender(childSessionId: string): Promise<ResolvedA2ASender | null> {
    if (!isValidSessionId(childSessionId)) return null;
    const active = this.activeChildren.get(childSessionId);
    if (!active?.originSessionId || !active.loop.hasActiveTurn()) return null;
    const meta = metadataIfReadable(this.deps.subAgentMemoryManager.sessions.readSessionMetadataStrict(childSessionId));
    if (
      meta?.sessionKind !== "subagent"
      || meta.originSessionId !== active.originSessionId
      || !meta.subAgentTitle
    ) {
      return null;
    }
    return {
      childSessionId,
      originSessionId: active.originSessionId,
      title: maskSubAgentText(meta.subAgentTitle).slice(0, 120),
      background: active.background,
      taskState: A2ATaskState.WORKING,
    };
  }

  async sendAgentMessage(input: A2AAgentSendRequest): Promise<A2AAgentSendResult> {
    const bus = this.deps.agentMessageBus;
    if (!bus) {
      log.warn(
        { senderChildSessionId: input.senderChildSessionId, recipient: input.recipient },
        "a2a agent message dropped: message bus unavailable",
      );
      return {
        ok: false,
        disposition: "dropped",
        reason: "message-bus-unavailable",
      };
    }
    if (input.waitForReply !== true) return bus.send(input);

    const active = this.activeChildren.get(input.senderChildSessionId);
    const questionWait = active?.questionWait;
    if (!active || !questionWait || questionWait.stage) {
      await bus.auditToolDrop({
        senderChildSessionId: input.senderChildSessionId,
        recipient: input.recipient,
        messageId: input.messageId,
        reason: "question-already-outstanding",
      });
      return {
        ok: false,
        disposition: "dropped",
        reason: "question-already-outstanding",
      };
    }

    const staged = await bus.stageQuestion(input);
    if (!staged.ok) return staged.result;
    const current = this.activeChildren.get(input.senderChildSessionId);
    const part = staged.result.canonicalMessage.parts[0];
    const canonicalPrompt = part && "text" in part && typeof part.text === "string"
      ? part.text.trim()
      : "";
    if (
      current !== active
      || current.questionWait !== questionWait
      || canonicalPrompt !== questionWait.prompt
    ) {
      const rolledBack = await bus.rollbackStagedQuestion(staged.stage);
      const reason = rolledBack ? "aborted" : "storage-failed";
      await bus.auditToolDrop({
        senderChildSessionId: input.senderChildSessionId,
        recipient: input.recipient,
        messageId: input.messageId,
        reason,
      });
      return { ok: false, disposition: "dropped", reason };
    }
    questionWait.stage = staged.stage;
    return staged.result;
  }

  async auditAgentSendDrop(input: A2AAgentSendAuditInput): Promise<void> {
    const bus = this.deps.agentMessageBus;
    if (bus) {
      await bus.auditToolDrop(input);
      return;
    }
    log.warn(
      {
        senderChildSessionId: input.senderChildSessionId,
        recipient: input.recipient,
        reason: input.reason,
      },
      "a2a agent message drop audit: message bus unavailable",
    );
  }

  async resolveSubAgentPeer(
    senderChildSessionId: string,
    recipientChildSessionId: string,
  ): Promise<ResolveSubAgentPeerResult> {
    if (!isValidSessionId(senderChildSessionId)) {
      return { ok: false, reason: "unknown-sender" };
    }
    if (!isValidSessionId(recipientChildSessionId)) {
      return { ok: false, reason: "unknown-recipient" };
    }

    const loadEndpoint = (
      childSessionId: string,
    ): {
      childSessionId: string;
      originSessionId: string;
      title: string;
      taskState: A2AProjectedTaskState;
    } | null => {
      const meta = metadataIfReadable(this.deps.subAgentMemoryManager.sessions.readSessionMetadataStrict(childSessionId));
      if (
        meta?.sessionKind !== "subagent"
        || !meta.originSessionId
        || !meta.subAgentTitle
      ) {
        return null;
      }
      return {
        childSessionId,
        originSessionId: meta.originSessionId,
        title: maskSubAgentText(meta.subAgentTitle).slice(0, 120),
        taskState: meta.subAgentTaskState ?? A2ATaskState.SUBMITTED,
      };
    };

    const sender = loadEndpoint(senderChildSessionId);
    if (!sender) return { ok: false, reason: "unknown-sender" };
    const recipient = loadEndpoint(recipientChildSessionId);
    if (!recipient) return { ok: false, reason: "unknown-recipient" };
    if (sender.originSessionId !== recipient.originSessionId) {
      return { ok: false, reason: "cross-origin" };
    }

    const active = this.activeChildren.get(recipientChildSessionId);
    // A freshly-created child is registered before metadata persistence so workspace revocation can see
    // it, but it is not message-routable until runTurn owns an active turn (the pre-run routing invariant).
    const recipientIsActive = active?.originSessionId === sender.originSessionId
      && active.loop.hasActiveTurn();
    return {
      ok: true,
      originSessionId: sender.originSessionId,
      sender: {
        childSessionId: sender.childSessionId,
        title: sender.title,
      },
      recipient: {
        childSessionId: recipient.childSessionId,
        title: recipient.title,
        taskState: recipientIsActive ? A2ATaskState.WORKING : recipient.taskState,
        ...(recipientIsActive
          ? { activeLoop: active.loop }
          : {}),
      },
    };
  }

  /** What decides the model of a sub-agent after its profile: what the person picked for the parent conversation, then the task. A
   * model that a judge chose for the parent is no pick. Without either it runs on the model in Settings. */
  private modelSourceOf({ delegatedTask, profileModel, originSessionId }: SubAgentSpawnInput):
    { picked: ChatRouteRef | undefined } | { delegatedTask: DelegatedTask } | undefined {
    if (!delegatedTask || profileModel) return undefined;
    const parent = originSessionId === undefined ? undefined
      : knownMetadata(this.deps.parentDeps.memoryManager.sessions.readSessionMetadataStrict(originSessionId));
    if (parent?.modelPick?.pinned) return { picked: parent.chatRoute };
    return parent?.subAgentsOnHard ? undefined : { delegatedTask };
  }

  /** Authorize downward directives from host-written spawn ownership, never transcript claims; nested parents are refused.
   * Persist before queueing and acknowledge only on injection; retain undelivered guidance for resume and refuse children that are neither live nor resumable. */
  async queueParentMessageToChild(
    originSessionId: string,
    childSessionId: string,
    text: string,
  ): Promise<ParentDirectiveDeliveryResult> {
    const delivered = await this.deliverParentMessageToChild(originSessionId, childSessionId, text);
    // A child that takes instructions from a scheduled wake turn carries them out after the wake has ended: from here on it reads no
    // session allow (the chat's, nor its own egress grants), like a child the wake spawned.
    if (delivered.ok && sessionAuthorityWithheld()) withholdSessionAuthorityForLifetime(childSessionId);
    return delivered;
  }

  private async deliverParentMessageToChild(
    originSessionId: string,
    childSessionId: string,
    text: string,
  ): Promise<ParentDirectiveDeliveryResult> {
    const messageId = createDlpSafeUuid();
    const audit = (type: "info" | "warn", outcome: string): void =>
      this.auditParentDirective(type, { originSessionId, childSessionId, messageId }, outcome);
    const refuse = (
      reason: ParentDirectiveDropReason,
    ): Extract<ParentDirectiveDeliveryResult, { ok: false }> => {
      audit("warn", "dropped:" + reason);
      return { ok: false, reason };
    };

    if (!isValidSessionId(originSessionId) || !isValidSessionId(childSessionId)) {
      return refuse("unknown-recipient");
    }
    if (originSessionId === childSessionId) return refuse("self-send");
    // Hop guard, checked BEFORE ownership: a sub-agent session directing anything would be a second hop on the parent axis, whatever it happens to own.
    const { sessions } = this.deps.subAgentMemoryManager;
    const sender = sessions.readSessionMetadataStrict(originSessionId);
    if (cannotBeRead(sender)) return refuse("record-unreadable");
    if ("metadata" in sender && sender.metadata.sessionKind === "subagent") return refuse("nested-parent");
    const child = sessions.readSessionMetadataStrict(childSessionId);
    if (cannotBeRead(child)) return refuse("record-unreadable");
    const meta = metadataIfReadable(child);
    if (meta?.sessionKind !== "subagent" || meta.originSessionId !== originSessionId) {
      // One verdict, two reasons; the same split sibling A2A already reports: "no such child" and "someone else's child" are different facts to an operator, and telling the parent
      // which one it hit is what keeps it from retrying an address that will never become its own. No disclosure here that `agent_list` does not already make: every session is this user's.
      return refuse(meta?.sessionKind === "subagent" ? "cross-origin" : "unknown-recipient");
    }
    if (typeof text !== "string" || text.length > PARENT_DIRECTIVE_MAX_CHARS) {
      return refuse("message-too-long");
    }
    const masked = maskSubAgentText(text).trim();
    if (masked.length === 0 || hasUnsafeDirectiveControlChars(masked)) {
      return refuse("invalid-message");
    }
    const envelope = formatParentDirective(masked);
    if (envelope.length > GUIDE_MAX_CHARS) return refuse("message-too-long");

    const mailbox = this.deps.parentDirectiveMailbox;
    if (!mailbox) return refuse("mailbox-unavailable");

    const active = this.activeChildren.get(childSessionId);
    const live = active?.originSessionId === originSessionId
      && active.loop.hasActiveTurn() === true;
    const taskState = meta?.subAgentTaskState ?? A2ATaskState.SUBMITTED;
    if (!live) {
      if (isA2ATerminalTaskState(taskState)) return refuse("terminal-recipient");
      // Registered but not yet holding a turn: the run exists and will accept a directive shortly, so this is a RETRY, not the "start it again"
      // advice `child-not-resumable` carries. The two look identical in persisted metadata (both WORKING), which is why the live registry decides here.
      if (active?.originSessionId === originSessionId) {
        return refuse("recipient-unavailable");
      }
      // Every half of the resume gate: the state SOT, the suspension reason `resumeWithPolicy` also requires, and the two resume-axis counters it checks before running a turn. Accepting on any subset would store
      // a directive whose only delivery path refuses structurally; and an exhausted child's refusal is permanent, so the directive would sit in the mailbox until the child's terminal cleanup discarded it unread.
      if (
        !isResumableSubAgentTaskState(taskState)
        || !meta?.subAgentSuspensionReason
        || this.spentResumeAxis(meta) !== null
      ) {
        return refuse("child-not-resumable");
      }
    }

    let stored: Awaited<ReturnType<ParentDirectiveMailbox["append"]>>;
    try {
      stored = await mailbox.append({ originSessionId, childSessionId, text: envelope });
    } catch {
      return refuse("storage-failed");
    }
    if (!stored.ok) return refuse(stored.reason);
    const entryId = stored.entry.id;

    if (!live) {
      audit("info", "mailbox");
      return { ok: true, disposition: "mailbox", childSessionId, messageId };
    }

    // No `approvalReasonPrefix`, deliberately. That field is the sibling path's force-ask trigger, and it belongs there: a sibling is a peer whose text the receiver never agreed to act on. The parent is this child's PRINCIPAL; it authored the task the child is already running,
    // and a spawn's instructions raise no force-ask. Making a mid-run amendment stricter than the instructions it amends would put a modal in front of every directive, which is how a real gate gets clicked through. The child's own tool calls remain gated exactly as they were.
    const queued = active!.loop.queueGuidanceWithDisposition(envelope, {
      onInjected: () => mailbox
        .acknowledge(childSessionId, [entryId])
        .then((removed) => audit(
          removed === 1 ? "info" : "warn",
          removed === 1 ? "injected" : "ack-failed",
        ))
        .catch(() => audit("warn", "ack-failed")),
      onDropped: (reason) => audit("warn", "deferred:" + reason),
    });
    if (queued === "queued") {
      audit("info", "queued");
      return { ok: true, disposition: "queued", childSessionId, messageId };
    }

    // The child stopped accepting guidance between the liveness check and the enqueue. The stored directive is only kept when the child landed
    // somewhere a resume can still deliver it from; otherwise it is removed, because an entry no path will read is worse than an error the parent can act on.
    // A state that cannot be read now may be such a one, so the directive stays too.
    const settled = sessions.readSessionMetadataStrict(childSessionId);
    const resumable = "metadata" in settled
      ? isResumableSubAgentTaskState(settled.metadata.subAgentTaskState ?? A2ATaskState.SUBMITTED)
      : cannotBeRead(settled);
    if (queued !== "queue-full" && resumable) {
      audit("info", "mailbox:" + queued);
      return { ok: true, disposition: "mailbox", childSessionId, messageId };
    }
    try {
      const removed = await mailbox.acknowledge(childSessionId, [entryId]);
      if (removed !== 1) return refuse("storage-failed");
    } catch {
      return refuse("storage-failed");
    }
    return refuse(queued === "queue-full" ? "pending-cap" : "recipient-unavailable");
  }

  /** Deliver a local user's steer to a work-board item's live execute child (permission-decision-tree.md S→T, then the child's own tree).
   * Authority is the host: the origin must be a work-board item origin and the child must be that origin's live child holding a turn; the
   * caller (the work-board engine) resolves the child from its own record, never from renderer input. The text goes in as host-fenced
   * guidance with no `principal` and no `approvalReasonPrefix`, so the child gains no user-keyboard capability (host terminal typing,
   * verified user quotes) and no other-principal floor ("Delegated work": the child inherits no controller authority). Nothing is stored
   * for resume: a work-board execute child is never resumed, so a child that is not live refuses. Audit records metadata only, never text. */
  queueHostDirectiveToWorkBoardChild(
    originSessionId: string,
    childSessionId: string,
    text: string,
    /** Told when the queued steer reaches the child's history, or why it never will. Called after the audit entry for the same outcome. */
    observer?: { onInjected?: () => void; onDropped?: (reason: GuidanceDropReason) => void },
  ): WorkBoardSteerDeliveryResult {
    const messageId = createDlpSafeUuid();
    const audit = (type: "info" | "warn", outcome: string): void =>
      this.auditWorkBoardSteer(type, { originSessionId, childSessionId, messageId }, outcome);
    const refuse = (
      reason: WorkBoardSteerDropReason,
    ): Extract<WorkBoardSteerDeliveryResult, { ok: false }> => {
      audit("warn", "dropped:" + reason);
      return { ok: false, reason };
    };

    if (parseWorkBoardOriginSessionId(originSessionId) === null || !isValidSessionId(childSessionId)) {
      return refuse("unknown-recipient");
    }
    if (typeof text !== "string" || text.length > PARENT_DIRECTIVE_MAX_CHARS) {
      return refuse("message-too-long");
    }
    const masked = maskSubAgentText(text).trim();
    if (masked.length === 0 || hasUnsafeDirectiveControlChars(masked)) {
      return refuse("invalid-message");
    }
    const envelope = formatUserSteerDirective(masked);
    if (envelope.length > GUIDE_MAX_CHARS) return refuse("message-too-long");

    const active = this.activeChildren.get(childSessionId);
    if (active?.originSessionId !== originSessionId || !active.loop.hasActiveTurn()) {
      return refuse("recipient-unavailable");
    }
    const queued = active.loop.queueGuidanceWithDisposition(envelope, {
      onInjected: () => {
        audit("info", "injected");
        observer?.onInjected?.();
      },
      onDropped: (reason) => {
        audit("warn", "deferred:" + reason);
        observer?.onDropped?.(reason);
      },
    });
    if (queued === "queued") {
      audit("info", "queued");
      return { ok: true, disposition: "queued", childSessionId, messageId };
    }
    return refuse(queued === "queue-full" ? "pending-cap" : "recipient-unavailable");
  }

  private auditWorkBoardSteer(
    level: "info" | "warn",
    input: { originSessionId: string; childSessionId: string; messageId: string },
    disposition: string,
  ): void {
    const itemId = parseWorkBoardOriginSessionId(input.originSessionId);
    logPermissionEvent("work_board_steer_delivery", {
      sessionId: permissionLogId(itemId === null ? input.originSessionId : String(itemId), "token") ?? "unknown",
      disposition: permissionLogReasonCode(disposition),
    }, level);
  }

  private auditParentDirective(
    level: "info" | "warn",
    input: { originSessionId: string; childSessionId: string; messageId: string },
    disposition: string,
  ): void {
    logPermissionEvent("work_board_steer_response", {
      sessionId: permissionLogId(isValidSessionId(input.originSessionId) ? input.originSessionId : "unknown", "session"),
      disposition: permissionLogReasonCode(disposition),
    }, level);
  }

  reserveQuestionWait(
    senderChildSessionId: string,
    prompt: string,
  ): ReserveQuestionWaitResult {
    const active = this.activeChildren.get(senderChildSessionId);
    if (
      !active
      || !active.loop.hasActiveTurn()
      || active.questionWait
      || !prompt.trim()
    ) {
      return { ok: false, reason: "question-already-outstanding" };
    }

    const token = Symbol(senderChildSessionId);
    active.questionWait = {
      token,
      prompt: normalizeSuspensionPrompt(
        prompt,
        QUESTION_SUSPENSION_PROMPT_FALLBACK,
      ),
    };
    return { ok: true, token };
  }

  async cancelQuestionWait(
    senderChildSessionId: string,
    token: unknown,
  ): Promise<boolean> {
    const active = this.activeChildren.get(senderChildSessionId);
    if (!active?.questionWait || active.questionWait.token !== token) return false;
    const { stage } = active.questionWait;
    delete active.questionWait;
    if (!stage) return true;
    return await this.deps.agentMessageBus?.rollbackStagedQuestion(stage) ?? false;
  }

  private questionDeliveryFailure(
    result: SubAgentSpawnResult,
    message: string,
  ): SubAgentSpawnResult {
    const masked = maskSubAgentText(message);
    return {
      summary: masked,
      toolCallCount: result.toolCallCount,
      turnCount: result.turnCount,
      childSessionId: result.childSessionId,
      entries: result.entries,
      ok: false,
      error: masked,
      ...(result.stopReason === "interrupted" || message === "sub-agent run interrupted"
        ? { stopReason: "interrupted" as const }
        : {}),
    };
  }

  private async prepareQuestionStageForPersistence(
    questionWait: ActiveSubAgentChild["questionWait"] | undefined,
    result: SubAgentSpawnResult,
  ): Promise<SubAgentSpawnResult> {
    normalizeResultSuspension(result);
    const expectsQuestion = result.suspension?.reason === "question";
    const stage = questionWait?.stage;
    const stageMatches = Boolean(
      stage
      && questionWait
      && result.suspension?.prompt === questionWait.prompt,
    );
    if (expectsQuestion && stageMatches) return result;

    if (stage) {
      const rolledBack = await this.deps.agentMessageBus?.rollbackStagedQuestion(stage)
        ?? false;
      if (!rolledBack) {
        return this.questionDeliveryFailure(
          result,
          "sub-agent question staging rollback failed",
        );
      }
    }
    return expectsQuestion
      ? this.questionDeliveryFailure(
          result,
          "sub-agent question delivery was not staged",
        )
      : result;
  }

  private async commitQuestionStageAfterPersistence(
    questionWait: ActiveSubAgentChild["questionWait"] | undefined,
    result: SubAgentSpawnResult,
  ): Promise<SubAgentSpawnResult> {
    if (result.suspension?.reason !== "question") return result;
    const stage = questionWait?.stage;
    const bus = this.deps.agentMessageBus;
    if (!stage || !bus) {
      return this.questionDeliveryFailure(
        result,
        "sub-agent question delivery commit is unavailable",
      );
    }
    const committed = await bus.commitStagedQuestion(stage);
    return committed.ok
      ? result
      : this.questionDeliveryFailure(
          result,
          "sub-agent question delivery commit failed: " + committed.reason,
        );
  }

  // The original caller can still receive a finished local answer. No new recipient,
  // mailbox acknowledgement, resumed turn, or durable transition is authorized here.
  private async keepCompletedLocalAnswer(
    run: TrackedSubAgentRun,
    result: SubAgentSpawnResult,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted || !result.ok || result.stopReason !== "end_turn" || result.suspension
      || run.taskState !== A2ATaskState.WORKING || !run.terminalCommitClaimed
      || this.trackedRuns.get(result.childSessionId) !== run
      || parseWorkBoardOriginSessionId(run.originSessionId) !== null) return false;
    log.warn("sub-agent session metadata is damaged; returning the answer without saving the run state");
    await this.cleanupChildShell(result.childSessionId);
    this.finalizeRun(run, result);
    return true;
  }

  private async cleanupChildShell(childSessionId: string): Promise<void> {
    // The child's tool calls ran under its own session id, so its background shells and saved shell directory end with it, through the same teardown a parent session uses.
    try {
      const report = await endShellSession(childSessionId);
      if (report?.state === "cleanup-unproven") {
        log.warn("sub-agent terminal shell cleanup unproven for %s", childSessionId);
      }
    } catch {
      log.warn("sub-agent terminal shell cleanup failed for %s", childSessionId);
    }
  }

  private async cleanupTerminalChildSession(
    childSessionId: string,
    taskState: A2AProjectedTaskState,
  ): Promise<void> {
    if (!isA2ATerminalTaskState(taskState)) return;
    await this.cleanupChildShell(childSessionId);
    // A finished child reads nothing more, so an undelivered parent directive addressed to it is now garbage that would otherwise hold a slot against the per-child cap forever.
    try {
      await this.deps.parentDirectiveMailbox?.discardForChild(childSessionId);
    } catch {
      log.warn(
        "sub-agent terminal parent directive cleanup failed for %s",
        childSessionId,
      );
    }
    try {
      const cleaned = await this.deps.agentMessageBus
        ?.cleanupTerminalRecipientMailbox?.(childSessionId);
      if (!cleaned || cleaned.ok) return;
      log.warn(
        "sub-agent terminal agent mailbox cleanup failed for %s",
        childSessionId,
      );
    } catch {
      log.warn(
        "sub-agent terminal agent mailbox cleanup failed for %s",
        childSessionId,
      );
    }
  }

  private registerActiveChild(args: {
    childSessionId: string;
    originSessionId?: string;
    claimRound?: SubAgentSpawnInput["claimRound"];
    wireProjectRoot?: string;
    title: string;
    loop: ConversationLoop;
    background: boolean;
  }): symbol {
    const lease = Symbol(args.childSessionId);
    this.activeChildren.set(args.childSessionId, {
      ...args,
      // Workspace removal supplies the same filesystem-canonical form. Freeze it here so symlink and dot-segment aliases cannot evade live aborts.
      ...(args.wireProjectRoot
        ? { wireProjectRoot: canonicalizePathForMatch(args.wireProjectRoot) }
        : {}),
      lease,
    });
    return lease;
  }

  private unregisterActiveChild(childSessionId: string, lease: symbol): void {
    const active = this.activeChildren.get(childSessionId);
    if (active?.lease !== lease) return;
    this.activeChildren.delete(childSessionId);
    active.loop.retirePromptCache();
    updateApprovalSurface({ kind: "release", sessionId: childSessionId });
    // The child shares the parent's SkillOverlay keyed by its own session id, and no `newConversation` ever fires for a child loop. Drop its entries here so a finished
    // run does not leave its skill_read authorization (and the map slot) behind for the rest of the app's life. A later resume re-establishes it with a fresh `skill_load`.
    this.deps.parentDeps.skillOverlay?.clear(childSessionId);

  }

  listRunStatuses(
    originSessionId: string,
    options?: SubAgentRunReadOptions,
  ): SubAgentRunSnapshot[] {
    return [...this.uniqueTrackedRuns()]
      .filter((run) => this.isRunVisibleToOrigin(run, originSessionId))
      .map((run) => {
        if (options?.deliversReportToParent === true) this.markTerminalReportRead(run);
        return this.snapshotRun(run);
      })
      .sort((a, b) => {
        if (a.status === "running" && b.status !== "running") return -1;
        if (a.status !== "running" && b.status === "running") return 1;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
  }

  getRunStatus(
    id: string,
    originSessionId: string,
    options?: SubAgentRunReadOptions,
  ): SubAgentRunSnapshot | null {
    const run = this.trackedRuns.get(id);
    if (run && !this.isRunVisibleToOrigin(run, originSessionId)) return null;
    if (!run) return null;
    if (options?.deliversReportToParent === true) this.markTerminalReportRead(run);
    return this.snapshotRun(run);
  }

  reportsOnlyFileReads(run: SubAgentRunSnapshot): boolean {
    return this.fileReadReports.has(run);
  }

  /** Only terminalReportPublished may retire a mailbox report; terminal task state can precede the actual result.
   * Record read and delivery independently so polling before enqueue cannot lose or duplicate the report. */
  private markTerminalReportRead(run: TrackedSubAgentRun): void {
    if (run.terminalReportPublished !== true) return;
    run.terminalReportObserved = true;
  }

  /** Sub-agent rows persisted under one parent session, newest first. Must go through the runner rather than the main MemoryManager: children live in their OWN namespace (`~/.ave/subagent/`, wired in
   * `createIsolatedConversationMemoryManagers`), so the main manager's sessions directory contains none of them. `getPersistedTranscript` below reaches the same store the same way. Rows only; a child's transcript is fetched separately, on demand. */
  listPersistedSpawnsForOrigin(originSessionId: string): RestoredSubAgentSession[] {
    if (!isValidSessionId(originSessionId)) return [];
    return this.deps.subAgentMemoryManager.sessions.listSubAgentSessionsForOrigin(originSessionId);
  }

  /** Transcript existence, independent of row metadata and current run state. */
  hasPersistedSession(sessionId: string): boolean {
    return this.deps.subAgentMemoryManager.sessions.hasSessionTranscript(sessionId);
  }

  /** Read a persisted child's title without loading or hydrating its transcript. */
  readPersistedSessionTitle(sessionId: string): SessionMetadataRead<{ title?: string }> {
    if (!isValidSessionId(sessionId)) return { failure: "missing" };
    const read = this.deps.subAgentMemoryManager.sessions.readSessionMetadataStrict(sessionId);
    if ("failure" in read) return read;
    const { sessionKind, subAgentTitle } = read.metadata;
    if (sessionKind !== "subagent") return { failure: "missing" };
    return { metadata: subAgentTitle ? { title: subAgentTitle } : {} };
  }

  /** The sub-agent sessions work-board items spawned, newest first; the rows the sidebar's conversation list shows beside the main sessions. Same reason as above for routing through the runner: the
   * children live in the sub-agent namespace, which only this class holds. The memory manager owns the classification (which origin names an item); this method only carries the page window through. */
  listWorkBoardRunSessions(
    options: Pick<ListSessionsOptions, "limit" | "before" | "beforeId" | "after"> = {},
  ): SessionListEntry[] {
    return this.deps.subAgentMemoryManager.sessions.listSessionsPage({
      ...options,
      kind: "subagent",
      workBoardRuns: true,
    });
  }

  /** Delete the stage sessions of a work-board item the board no longer holds, through the ordinary session delete. A task delete
   * the user asked for removes that task's own records (uninstall, which keeps user data, is a different path). "Gone" is read from
   * the board each time (workBoardItemIds), never remembered, so a later task that reuses the id keeps its stages. A stage a live
   * run owns is kept; it is deleted when that run is finalized (finalizeRun) or by the next boot sweep. Returns the ids deleted. */
  async deleteWorkBoardItemSessions(itemId: number): Promise<string[]> {
    // The caller has just deleted the item; without a board probe its word stands.
    if (this.deps.workBoardItemIds && (await this.workBoardHeldIds())?.has(itemId) !== false) return [];
    const deleted: string[] = [];
    const origin = workBoardOriginSessionId(itemId);
    for (const { id } of this.deps.subAgentMemoryManager.sessions.listSessions({ kind: "subagent", originSessionId: origin })) {
      if (this.hasLiveRun(id)) continue;
      if (await this.deleteStageSession(id)) deleted.push(id);
    }
    return deleted;
  }

  /** At boot, delete the stage sessions of every work-board item the board no longer holds and no live run owns: a delete whose
   * cleanup a quit or a failed shell teardown cut short is finished here. Returns the ids deleted. */
  async sweepDeletedWorkBoardStages(): Promise<string[]> {
    const held = await this.workBoardHeldIds();
    if (!held) return [];
    const deleted: string[] = [];
    for (const { id, workBoardItemId } of this.deps.subAgentMemoryManager.sessions.listSessions({ kind: "subagent", workBoardRuns: true })) {
      if (workBoardItemId === undefined || held.has(workBoardItemId) || this.hasLiveRun(id)) continue;
      if (await this.deleteStageSession(id)) deleted.push(id);
    }
    return deleted;
  }

  /** One read of the item ids the board holds; undefined (keep every stage) without a board, or while it cannot be read. */
  private async workBoardHeldIds(): Promise<ReadonlySet<number> | undefined> {
    const read = this.deps.workBoardItemIds;
    if (!read) return undefined;
    try {
      return await read();
    } catch (error) {
      log.warn({ err: error }, "Work board could not be read; stage sessions are kept");
      return undefined;
    }
  }

  /** A run of the session that is not yet finalized: in its turn, waiting on an approval card, or unwinding after an interrupt.
   * A run finalized waiting for input (a suspension or the round cap) has no process left and is not live. */
  private hasLiveRun(sessionId: string): boolean {
    const run = this.trackedRuns.get(sessionId);
    return run !== undefined && run.finalized !== true;
  }

  /** A stage run just finalized: delete its session if the board no longer holds its item. */
  private async cleanupFinalizedStage(sessionId: string, itemId: number): Promise<void> {
    if ((await this.workBoardHeldIds())?.has(itemId) !== false || this.hasLiveRun(sessionId)) return;
    await this.deleteStageSession(sessionId);
  }

  /** The ordinary delete's order: end the session's shells for deletion (a failed teardown keeps the session), delete it, then end
   * its session-scoped grants. */
  private async deleteStageSession(id: string): Promise<boolean> {
    const sessions = this.deps.subAgentMemoryManager.sessions;
    if (sessions.wasSessionDeleted(id)) return false;
    try {
      const removed = await sessions.tryTrackSessionDeletion(id, async () => {
        await endShellSession(id, { forDeletion: true });
        await sessions.deleteSession(id);
        endSessionScopedPermissions(id, this.deps.parentDeps.permissionManager);
        return true;
      });
      return removed === true;
    } catch (error) {
      log.warn({ err: error }, "Work-board stage session could not be deleted");
      return false;
    }
  }

  /** List ordinary child conversations from the same store that records their origin. */
  listSubAgentSessions(
    options: Pick<ListSessionsOptions, "limit" | "before" | "beforeId" | "after" | "projectRoot" | "includeUnscoped" | "originSessionId"> = {},
  ): SessionListEntry[] {
    return this.deps.subAgentMemoryManager.sessions.listSessionsPage({ ...options, kind: "subagent", workBoardRuns: false });
  }

  getSessionListEntry(sessionId: string): SessionListEntry | null {
    const session = this.deps.subAgentMemoryManager.sessions.getSessionListEntry(sessionId);
    return session?.sessionKind === "subagent" ? session : null;
  }

  createSidebarListing() {
    return this.deps.subAgentMemoryManager.sessions.createSidebarListing();
  }

  getSessionActivity(sessionId: string): SessionActivity | undefined {
    const run = this.trackedRuns.get(sessionId);
    if (!run) return undefined;
    const status = this.snapshotRun(run).status;
    return { sessionId, running: status === "running", attention: status === "waiting" };
  }

  getSessionActivitySnapshot(): SessionActivitySnapshot {
    const sessions = [...new Set([...this.uniqueTrackedRuns()].map((run) => run.childSessionId))].map((id) => this.getSessionActivity(id))
      .filter((row): row is SessionActivity => row !== undefined);
    return { sessions };
  }

  /** Whether `childSessionId` is a sub-agent this exact parent spawned. Answers ownership from the record the HOST wrote at spawn time rather than from the parent's transcript, which compaction may have stripped
   * the linking tool_result out of. Both ids must be well-formed and the child must actually be a sub-agent session: a main session id must never satisfy this, or it would become a way to read another conversation. */
  isPersistedSpawnOfOrigin(originSessionId: string, childSessionId: string): boolean {
    if (!isValidSessionId(originSessionId) || !isValidSessionId(childSessionId)) return false;
    const meta = metadataIfReadable(this.deps.subAgentMemoryManager.sessions.readSessionMetadataStrict(childSessionId));
    return meta?.sessionKind === "subagent" && meta.originSessionId === originSessionId;
  }

  getPersistedTranscript(
    request: PersistedSubAgentTranscriptRequest,
  ): PersistedSubAgentTranscriptResult {
    const childSessionId = typeof request.childSessionId === "string" && isValidSessionId(request.childSessionId)
      ? request.childSessionId
      : undefined;
    if (!childSessionId) return { ok: false, error: "invalid-child-session-id" };

    const makeResult = (id: string, meta: SubAgentSessionMetadata) => {
      const loaded = this.deps.subAgentMemoryManager.sessions.loadSession(id);
      if (!Array.isArray(loaded)) return null;
      const hydrated = this.deps.subAgentMemoryManager.sessions.rehydrateToolResultArtifacts(id, loaded);
      const messages = hydrated
        .filter(isGenericMessage)
        .map(hideUnhydratedToolResultStub)
        .map(serializeHistoryMessage);
      const model = meta ? storedSubAgentModel(meta) : undefined;
      return {
        ok: true as const,
        childSessionId: id,
        messages,
        ...(meta?.subAgentTitle ? { title: meta.subAgentTitle } : {}),
        ...(meta?.spawnId ? { spawnId: meta.spawnId } : {}),
        ...(meta?.originToolUseId ? { originToolUseId: meta.originToolUseId } : {}),
        ...(model ? { model } : {}),
      };
    };

    for (const id of [childSessionId]) {
      const meta = metadataIfReadable(this.deps.subAgentMemoryManager.sessions.readSessionMetadataStrict(id));
      if (meta?.sessionKind !== "subagent") continue;
      if (request.originSessionId) {
        if (meta.originSessionId !== request.originSessionId) continue;
      }
      const result = makeResult(id, meta);
      if (result) return result;
    }
    return { ok: false, error: "sub-agent-transcript-not-found" };
  }

  interruptRun(id: string, originSessionId: string): { ok: boolean; message: string; run?: SubAgentRunSnapshot } {
    const run = this.trackedRuns.get(id);
    if (!run || !this.isRunVisibleToOrigin(run, originSessionId)) {
      return { ok: false, message: `sub-agent run not found: ${id}` };
    }
    if (run.status !== "running" || !run.abort) {
      return {
        ok: false,
        message: `sub-agent run is not running: ${id}`,
        run: this.snapshotRun(run),
      };
    }
    run.abort();
    this.updateRun(run, {
      status: "interrupted",
      taskState: projectSubAgentRunState("interrupted"),
      stopReason: "interrupted",
    });
    return {
      ok: true,
      message: `interrupt requested for sub-agent run: ${id}`,
      run: this.snapshotRun(run),
    };
  }

  private *uniqueTrackedRuns(): Iterable<TrackedSubAgentRun> {
    const seen = new Set<TrackedSubAgentRun>();
    for (const run of this.trackedRuns.values()) {
      if (seen.has(run)) continue;
      seen.add(run);
      yield run;
    }
  }

  private snapshotRun(run: TrackedSubAgentRun): SubAgentRunSnapshot {
    const pendingApproval = run.status === "running"
      ? this.deps.parentDeps.approvalGate?.pendingSessionApproval?.(run.childSessionId)
      : null;
    const snapshot: SubAgentRunSnapshot = {
      ...(run.spawnId ? { spawnId: run.spawnId } : {}),
      childSessionId: run.childSessionId,
      title: run.title,
      status: pendingApproval ? "waiting" : run.status,
      taskState: pendingApproval ? A2ATaskState.INPUT_REQUIRED : run.taskState,
      ...(pendingApproval ? { pendingApproval } : {}),
      startedAt: run.startedAt,
      updatedAt: run.updatedAt,
      toolCallCount: run.toolCallCount,
      turnCount: run.turnCount,
      entries: run.entries,
      ...(run.summary !== undefined ? { summary: run.summary } : {}),
      ...(run.error !== undefined ? { error: run.error } : {}),
      ...(run.stopReason !== undefined ? { stopReason: run.stopReason } : {}),
      ...(run.suspension !== undefined ? { suspension: run.suspension } : {}),
    };
    if (run.onlyFileReads) this.fileReadReports.add(snapshot);
    return snapshot;
  }

  private trackRun(args: {
    spawnId?: string;
    childSessionId: string;
    originSessionId?: string;
    title: string;
    abort?: () => void;
    onTerminal?: (result: SubAgentSpawnResult) => void;
    initialTaskState?: A2AProjectedTaskState;
    registerChildAlias?: boolean;
  }): TrackedSubAgentRun {
    const now = new Date().toISOString();
    const taskState = args.initialTaskState ?? projectSubAgentRunState("submitted");
    const run: TrackedSubAgentRun = {
      ...(args.spawnId ? { spawnId: args.spawnId } : {}),
      childSessionId: args.childSessionId,
      ...(args.originSessionId ? { originSessionId: args.originSessionId } : {}),
      title: args.title,
      status: subAgentRunStatusFromTaskState(taskState),
      taskState,
      startedAt: now,
      updatedAt: now,
      toolCallCount: 0,
      turnCount: 0,
      entries: [],
      ...(args.abort ? { abort: args.abort } : {}),
      ...(args.onTerminal ? { onTerminal: args.onTerminal } : {}),
    };
    if (args.registerChildAlias !== false) {
      this.trackedRuns.set(args.childSessionId, run);
    }
    if (args.spawnId) this.trackedRuns.set(args.spawnId, run);
    this.pruneTrackedRuns();
    return run;
  }

  private attachTrackedRunChildAlias(run: TrackedSubAgentRun): void {
    this.trackedRuns.set(run.childSessionId, run);
  }

  private isRunVisibleToOrigin(run: TrackedSubAgentRun, originSessionId: string): boolean {
    return Boolean(originSessionId) && run.originSessionId === originSessionId;
  }

  private updateRun(
    run: TrackedSubAgentRun,
    patch: Partial<Omit<TrackedSubAgentRun, "spawnId" | "childSessionId" | "title" | "startedAt">>,
  ): void {
    if (
      patch.taskState !== undefined
      && !canTransitionA2ATaskState(run.taskState, patch.taskState)
    ) {
      return;
    }
    if (patch.taskState === undefined && isA2ATerminalTaskState(run.taskState)) {
      return;
    }
    const normalizedPatch = patch.taskState === undefined
      ? patch
      : {
          ...patch,
          status: subAgentRunStatusFromTaskState(patch.taskState),
        };
    Object.assign(run, normalizedPatch, { updatedAt: new Date().toISOString() });
  }

  private finalizeRun(
    run: TrackedSubAgentRun,
    result: SubAgentSpawnResult,
  ): void {
    result.summary = maskSubAgentText(result.summary);
    if (result.error !== undefined) {
      result.error = maskSubAgentText(result.error);
    }
    normalizeResultSuspension(result);
    const taskState = projectSubAgentResultState(result);
    const status = subAgentRunStatusFromTaskState(taskState);
    const patch: Partial<Omit<TrackedSubAgentRun, "spawnId" | "childSessionId" | "title" | "startedAt">> = {
      status,
      taskState,
      toolCallCount: result.toolCallCount,
      turnCount: result.turnCount,
      entries: result.entries,
      stopReason: result.stopReason,
      suspension: result.suspension,
      ...(result.continuationNotStarted ? { continuationNotStarted: true } : {}),
    };
    if (status === "error") {
      patch.error = result.error ?? result.summary;
      delete run.summary;
    } else {
      patch.summary = result.summary;
      delete run.error;
    }
    delete run.abort;
    this.updateRun(run, patch);
    run.terminalCommitClaimed = isA2ATerminalTaskState(run.taskState);
    run.finalized = true;
    // A stage whose task the board no longer holds is deleted now that nothing of its run is running (its terminal shell cleanup
    // has already run). The board is read here, so a task that reuses the id keeps its stages.
    const workBoardItemId = parseWorkBoardOriginSessionId(run.originSessionId);
    if (workBoardItemId !== null) void this.cleanupFinalizedStage(run.childSessionId, workBoardItemId);
    // Ask `updateRun` whether it took the patch: on refusal the summary, error, and transcript above never reached the run either, and only a landed result is a report a reader can be told it
    // has already seen. This is also what separates a finished run from one that merely READS terminal while it unwinds; an abort request and the pre-await terminal claim both get there first.
    if (run.taskState === taskState) {
      run.terminalReportPublished = true;
      if (result.onlyFileReads) run.onlyFileReads = true;
    }
    // The renderer frame leaves from HERE, inside the step that publishes the terminal state, and never from the caller that later awaits the run. Between those two points a parent polling `agent_status` used to be able to read `done` and answer from it while the sub-agent panel still showed the run as live.
    // Emitting synchronously after the state write closes that window: no other code can observe the run between the two lines. Fired even when the patch was refused: the frame reports the outcome the runner is returning to its caller, and a run whose result the state machine turned away still has to stop drawing as live.
    const onTerminal = run.onTerminal;
    if (onTerminal === undefined) return;
    delete run.onTerminal;
    try {
      onTerminal(result);
    } catch (err) {
      // A renderer sink that throws must not leave the run half-committed.
      log.warn(
        {
          childSessionId: run.childSessionId,
          errorName: err instanceof Error ? err.name : "UnknownError",
        },
        "sub-agent completion observer failed",
      );
    }
  }

  private pruneTrackedRuns(): void {
    const unique = [...this.uniqueTrackedRuns()];
    if (unique.length <= MAX_TRACKED_RUNS) return;
    const removable = unique
      // A run not yet finalized stays tracked: it is live, and its stage session must not read as unowned.
      .filter((run) => run.status !== "running" && run.finalized === true && !run.ephemeralParentDelivery)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    for (const run of removable.slice(0, unique.length - MAX_TRACKED_RUNS)) {
      this.trackedRuns.delete(run.childSessionId);
      if (run.spawnId) this.trackedRuns.delete(run.spawnId);
    }
  }

  /** The user's configured sub-agent round budget, or `null` when it is unset or not a usable number. Returning `null` rather than a substituted default keeps the resolution order in
   * `spawn()` readable as a single `??` chain and leaves MAX_TURNS_DEFAULT as the one place the fallback value is written. The caller normalizes it (minimum of 1); it is never narrowed downward. */
  private configuredRoundBudget(): number | null {
    const configured = this.deps.parentDeps.settingsService.get("chat")?.subAgentMaxRounds;
    if (typeof configured !== "number" || !Number.isFinite(configured)) return null;
    return Math.floor(configured);
  }

  /** The normalized round budget one invocation may run; the same resolution `spawn()` and `resume()` use. The `agent_spawn` tool reads it to size its executor wall clock: the
   * round setting has no maximum, so a FIXED ceiling silently reinstates the bound that setting exists to remove, killing a long agent by the clock instead of by its budget. */
  roundBudget(): number {
    return normalizeRoundBudget(this.configuredRoundBudget() ?? MAX_TURNS_DEFAULT);
  }

  /** The parent registry every child is scoped from; the same one `buildChildDeps` narrows with a {@link SubAgentToolScope}. A caller that needs a SUBSET of the parent surface reads the registry's own per-tool `category` through this and derives the
   * names, instead of writing a name list that has to be edited whenever a tool is added. Deriving is what keeps host code free of plugin-specific names: a plugin tool joins a derived set because of what it declares, not because the host learned it exists. */
  parentToolRegistry(): ToolRegistry {
    return this.deps.toolRegistry;
  }

  /** Resume-axis cumulative ceiling, scaled to the CONFIGURED budget so the resume-loop protection stays
   * proportional instead of becoming an absolute ceiling that binds below what one spawn is allowed to run. */
  private cumulativeRoundsCeiling(): number {
    return CUMULATIVE_ROUNDS_BUDGET_MULTIPLIER * this.roundBudget();
  }

  /** Which resume-axis guard this suspended child has already spent, if any. ONE predicate for the two guards `resume()` enforces before it runs a turn, so the ACCEPTANCE side (`queueParentMessageToChild`, `agent_list`'s `resumable` flag) and
   * the DELIVERY side cannot drift. Both axes are deterministic; nothing a later resume does can lower a spent counter; which is what makes "already exhausted" a fact the acceptance side may act on rather than a race it would be guessing at. */
  private spentResumeAxis(meta: {
    subAgentSuspensionReason?: string;
    budgetResumeCount?: number;
    resumeCount?: number;
    cumulativeRounds?: number;
  }): "budget-resumes" | "cumulative-rounds" | null {
    const priorBudgetResumeCount = Math.max(
      meta.budgetResumeCount ?? 0,
      meta.resumeCount ?? 0,
    );
    if (
      meta.subAgentSuspensionReason === "budget"
      && priorBudgetResumeCount >= MAX_RESUMES
    ) {
      return "budget-resumes";
    }
    if ((meta.cumulativeRounds ?? 0) >= this.cumulativeRoundsCeiling()) {
      return "cumulative-rounds";
    }
    return null;
  }

  /** Whether a resume of this child would be refused before running a turn. Read by `agent_list` so the `resumable` flag it advertises means what it
   * says: a child whose resume budget is spent is INPUT_REQUIRED forever, and offering it as resumable spends a parent round on a guaranteed refusal. */
  isResumeExhausted(childSessionId: string): boolean {
    const meta = metadataIfReadable(this.deps.subAgentMemoryManager.sessions.readSessionMetadataStrict(childSessionId));
    if (!meta) return false;
    return this.spentResumeAxis(meta) !== null;
  }

  /** Shared child-loop reconstruction used by BOTH `spawn()` and `resume()`. Returns the composed {@link ConversationLoopDeps}, the grant the child ended up with (its frozen permission surface, ready to persist), and the wrapped
   * ApprovalGate. A stage's descendants select tools from the stage's actual registry. */
  private buildChildDeps(args: {
    /** @see SubAgentToolScope */
    toolScope: SubAgentToolScope;
    includeAgentSend?: boolean;
    title: string;
    profileModel: string | undefined;
    /** The parent behind this run, when it has one that could answer for it. `null` leaves the child's approvals on the path they took before tier 2 existed: straight to the user. */
    approvalProvenance: SubAgentApprovalProvenance | null;
    /** See {@link SubAgentSpawnInput.attended}. */
    attended: boolean;
    unattendedStage?: boolean;
    unattendedEnvelope?: StageEnvelope;
    unattendedReadOnly?: boolean;
    stageOutputTool?: Tool;
    stageFailureTool?: Tool;
    stageSpawnEnabled?: boolean;
    parentStage?: { registry: ToolRegistry; activePluginIds: ReadonlySet<string> };
    ownComputer?: boolean;
  }): {
    childDeps: ConversationLoopDeps;
    grantedScope: PersistedSubAgentToolScope;
  } {
    // Build the sub-agent's tool surface. The blocklist (agent_spawn) is stripped on every branch, including `parent-all`, which starts from the full registry and
    // intersects with it. `agent_send` is dropped here and re-registered below, because it is the parent channel rather than a source tool: see SubAgentToolScope.
    const scope = args.toolScope;
    const registry = args.parentStage?.registry ?? this.deps.toolRegistry;
    const envelope = args.unattendedEnvelope;
    const effects = createToolEffectResolver(registry);
    const allowedByLane = (tool: Tool): boolean => envelope
      ? (!args.unattendedReadOnly || isUnattendedReadTool(tool)) && unattendedEnvelopeTool(tool, envelope, effects)
      : !args.unattendedStage || isUnattendedReadTool(tool);
    const exposeAgentSend = !args.unattendedStage && args.parentStage === undefined && (args.includeAgentSend === true
      || (scope.kind === "exactly" && scope.names.includes("agent_send")));
    const allowlist = scope.kind === "parent-all"
      ? null
      : scope.kind === "deny-all"
        ? []
        : scope.names.filter((name) => !SUB_AGENT_TOOL_BLOCKLIST.has(name));
    const baseToolNames = allowlist
      ? allowlist.filter((name) => name !== "agent_send")
      : registry
          .listAll()
          .map((tool) => tool.name)
          .filter((name) =>
            !SUB_AGENT_TOOL_BLOCKLIST.has(name) && name !== "agent_send");
    const scopedRegistry = registry.createScopedView(baseToolNames.filter(name => {
      const tool = registry.findByName(name);
      if (!tool || !allowedByLane(tool) || (args.ownComputer && !(tool.source === "builtin" && OWN_COMPUTER_JOB_TOOLS.has(name)))) return false;
      return args.parentStage === undefined || tool.source !== "plugin"
        || (tool.pluginId !== undefined && args.parentStage.activePluginIds.has(tool.pluginId));
    }));
    if (args.stageSpawnEnabled) {
      for (const name of STAGE_SUB_AGENT_TOOLS) {
        const tool = registry.findByName(name);
        if (tool?.source !== "builtin") continue;
        scopedRegistry.register(tool);
      }
    }
    if (!args.unattendedStage && args.stageOutputTool) scopedRegistry.register(args.stageOutputTool);
    const recoveryTool = createReadToolResultChunkTool();
    if (args.parentStage === undefined && scopedRegistry.size > 0 && !scopedRegistry.findByName(recoveryTool.name)
      && allowedByLane(recoveryTool)) scopedRegistry.register(recoveryTool);
    // The tree's named exception: an unattended stage may report its task as broken. Only the stage's own bound copy is offered,
    // and only when the linked envelope lists it; the main-registry entry stays hidden and refusing.
    const failureTool = args.stageFailureTool;
    if (failureTool && args.unattendedStage && args.parentStage === undefined && envelope?.tools.includes(failureTool.name)
      && isStageReportFailureTool(failureTool)) scopedRegistry.register({ ...failureTool, modelVisible: true });
    if (exposeAgentSend) {
      const agentSend = this.deps.toolRegistry.findByName("agent_send");
      if (agentSend) scopedRegistry.register({ ...agentSend, modelVisible: true });
    }
    // Browser actions are not registry tools: an exactly-scope that names any of them (persisted legacy names included)
    // limits browser_execute's inner calls to those actions instead of being dropped, so the scope never widens.
    const scopedBrowserActions = allowlist?.filter((name) => BROWSER_ACTION_NAMES.has(name)) ?? [];
    if (scopedBrowserActions.length > 0) scopedRegistry.limitBrowserActions(scopedBrowserActions);
    const scopedTools = scopedRegistry.listAll();
    const forcedActivePluginIds = new Set(
      allowlist || args.parentStage || envelope
        ? scopedTools
            .filter((tool) => tool.source === "plugin" && tool.pluginId)
            .map((tool) => tool.pluginId as string)
        : [],
    );
    const forcedActiveToolNames = allowlist || envelope
      ? new Set(scopedTools.map((tool) => tool.name))
      : undefined;

    // Wrap the parent ApprovalGate so approval requests from this sub-agent's tool calls show "[Sub-Agent: <title>]" in their reason text.
    const wrappedApprovalGate = !args.unattendedStage && this.deps.parentDeps.approvalGate
      ? makeSubAgentApprovalAdapter(
          this.deps.parentDeps.approvalGate,
          args.title,
          args.approvalProvenance,
        )
      : undefined;

    // Compose deps for the child loop. We share the parent's permissionManager, hookRunner so the child plays by the same security rules. History is fresh because ConversationLoop.constructor instantiates a new ConversationHistory (spawn);
    // resume re-hydrates it via loadSession. API keys resolve through the configured vendor catalog. Codex subscription selection has its own live catalog in main, while ACP subscriptions intentionally retain their persisted default model.
    const llmSettings = this.deps.parentDeps.settingsService.get("llm");
    const subscriptionRuntime = llmSettings.activeChatRuntime?.kind === "subscription"
      ? llmSettings.activeChatRuntime
      : undefined;
    const resolvedModel = resolveSubAgentModel(
      args.profileModel,
      llmSettings.provider,
      subscriptionRuntime,
      isLLMVendor(llmSettings.provider) ? cachedLiveModelIds(llmSettings, llmSettings.provider) : [],
    );

    // A builder carries mutable project/session overlay state. Never share it with a child: doing so can
    // make the child read the parent's project memory, or leave child state behind for the next parent turn.
    const childSystemPromptBuilder = this.deps.parentDeps.systemPromptBuilder.createIsolated({
      memoryManager: this.deps.subAgentMemoryManager,
      toolRegistry: scopedRegistry,
      // Skills, extensions and MCP servers are not offered to such a job, so it does not hear of them either.
      ...(args.ownComputer ? { getAvailableSkills: undefined, getPluginCards: undefined, mcpServerGuidanceProvider: undefined, projectInstructionsFolderOnly: true } : {}),
    });

    const caller = turnExtensionPolicyContext.getStore();
    // A refused call that the person runs again from the settings belongs to no turn. They have just answered its card.
    const ranAgain = currentEffectGateContext()?.permissionContext?.manualRerun === true;
    const parentSurface = this.deps.parentDeps.approvalSurface;
    const surfaceOfCaller = (): ApprovalSurface => args.unattendedStage || caller?.start === undefined && !args.attended && !ranAgain
      ? "unavailable" : caller?.start === undefined ? parentSurface : caller.approvalSurface ?? parentSurface;
    const childDeps: ConversationLoopDeps = {
      ...this.deps.parentDeps,
      toolRegistry: scopedRegistry,
      systemPromptBuilder: childSystemPromptBuilder,
      // Route the child's session persistence to the ISOLATED subagent store (`~/.ave/subagent/`), never the parent's main-chat MemoryManager. Reusing the parent store is what leaked orphan sub-agent JSONL into
      // the main `~/.ave/sessions/` list; the child's saveSession/loadSession (via `self.deps.memoryManager` in run-turn) now target the subagent namespace under the regex-valid childSessionId set by the caller.
      memoryManager: this.deps.subAgentMemoryManager,
      approvalGate: wrappedApprovalGate,
      // These are the app's own dependencies. Where nobody can answer the turn that starts or continues the helper, nobody can answer the helper.
      ...(caller?.start === undefined ? args.attended || ranAgain ? {} : { headless: true }
        : nobodyToAsk(caller) ? { headless: caller.headless } : {}),
      ...(args.unattendedStage ? { headless: true } : {}),
      // The caller's answer as of each call: who can be asked may come and go while the helper works.
      get approvalSurface() { return surfaceOfCaller(); },
      unattendedMcpEnabled: envelope ? true : undefined,
      // Sub-agent runs are fire-and-forget; no post-turn hook chain to keep the parent session unaffected.
      postTurnHookChain: undefined,
      // The child's sessions live in the sub-agent namespace; the parent's predicate scans the window's main loops and must not judge them.
      sessionHeldElsewhere: undefined,
      // Sub-agent does not request_plugin (its tool surface is fixed at spawn).
      pluginRuntime: undefined,
      forcedActivePluginIds,
      ...(forcedActiveToolNames ? { forcedActiveToolNames } : {}),
      // The sub-agent shares the parent's read-skill registry; its reads are keyed by the child's own session id, so `skill_read` authorization never crosses between parent and child.
      skillOverlay: this.deps.parentDeps.skillOverlay,
      // #1112: per-profile model override. Undefined keeps the active runtime's persisted model selection.
      modelOverride: resolvedModel ?? undefined,
    };
    // The grant as resolved, not as requested: what a resume must re-scope to exactly, and the only form that
    // reaches disk. A registry view that yielded nothing is `deny-all`; the one kind an empty name list means.
    const grantedNames = scopedTools.map((tool) => tool.name);
    const grantedScope: PersistedSubAgentToolScope = grantedNames.length > 0
      ? exactToolScope(grantedNames)
      : DENY_ALL_TOOL_SCOPE;
    return { childDeps, grantedScope };
  }

  /** Spawn a sub-agent and run it inline. Returns the final summary text. */
  async spawn(
    input: SubAgentSpawnInput,
    callbacks?: SubAgentSpawnCallbacks,
  ): Promise<SubAgentSpawnResult> {
    return await this.runSpawn(input, callbacks);
  }

  async spawnStageSubAgent(
    stageSessionId: string,
    input: StageSubAgentInput,
    callbacks?: SubAgentSpawnCallbacks,
    abortSignal?: AbortSignal,
    activePluginIds: ReadonlySet<string> = new Set(),
  ): Promise<SubAgentSpawnResult> {
    if (("stageSubAgents" in input && input.stageSubAgents !== undefined)
      || ("onStageSubAgentLinked" in (callbacks ?? {}))) {
      throw new Error("Stage descendants cannot delegate");
    }
    if (input.approvalProvenance != null || ("parentAuthoredTask" in input && input.parentAuthoredTask !== undefined)) {
      throw new Error("Stage descendants cannot carry approval provenance");
    }
    const stage = this.stageSubAgentScopes.get(stageSessionId);
    const ended = () => this.buildFailureResult(buildChildSessionId(stageSessionId), t("be_agentSpawn.stageEnded"));
    if (!stage || stage.signal.aborted || abortSignal?.aborted) return ended();
    if (stage.spawned >= stage.authority.max) {
      return this.buildFailureResult(buildChildSessionId(stageSessionId),
        t("be_agentSpawn.stageSpawnLimit", { max: String(stage.authority.max) }), { stopReason: "blocked" });
    }
    if (input.toolScope.kind === "exactly") {
      for (const name of input.toolScope.names) {
        const tool = stage.child.deps.toolRegistry.findByName(name);
        if (tool?.source === "plugin" && (!tool.pluginId || !activePluginIds.has(tool.pluginId))) {
          return this.buildFailureResult(buildChildSessionId(stageSessionId),
            t("be_agentSpawn.stageExtensionOutOfScope", { tool: name }), { stopReason: "blocked" });
        }
      }
    }

    const parentStage = { stage, abortSignal, activePluginIds: new Set(activePluginIds) };
    stage.spawned += 1;
    let linked = false;
    let release: (() => void) | undefined;
    // Register the promise before linking can notify progress or synchronously re-enter Stop.
    const run = Promise.resolve().then(() => {
      if (stage.signal.aborted || abortSignal?.aborted) return ended();
      return this.runSpawn({
        ...input,
        ...stage.child.getSessionProjectContext(),
        title: `${stage.authority.stageName} › ${input.title}`,
        originSessionId: stageSessionId,
        maxRounds: stage.maxRounds,
        unattendedStage: stage.unattendedStage,
        hostInputTaint: stage.hostInputTaint,
      }, {
        ...callbacks,
        onLinked: ({ childSessionId }) => {
          release = stage.bind(childSessionId, input.title);
          callbacks?.onLinked?.({ childSessionId });
          linked = true;
        },
      }, undefined, undefined, parentStage);
    }).finally(() => {
      try {
        release?.();
      } finally {
        if (!linked) stage.spawned -= 1;
        stage.pending.delete(run);
      }
    });
    stage.pending.add(run);
    return await run;
  }

  /** A job from another of the owner's computers, in a conversation of its own that belongs to no other one here. */
  async runOwnComputerJob(
    /** `id` is a UUID: it stands where a child names the conversation that started it, and names the turn, so that its edits can be undone. */
    job: { readonly id: string; readonly title: string; readonly text: string; readonly projectRoot: string; readonly authority: OwnComputerAuthority },
    callbacks: SubAgentSpawnCallbacks,
  ): Promise<SubAgentSpawnResult> {
    let release: (() => void) | undefined;
    try {
      return await this.runSpawn({
        title: job.title, instructions: job.text, toolScope: { kind: "parent-all" }, originSessionId: job.id,
        projectRoot: job.projectRoot, background: true, attended: true, ownComputer: job.authority,
      }, {
        ...callbacks,
        onLinked: (link) => {
          release = holdJobShellToFolder(link.childSessionId, job.projectRoot);
          callbacks.onLinked?.(link);
        },
      });
    } finally {
      release?.();
    }
  }

  stopOwnComputerJob(jobId: string, childSessionId: string): void {
    this.interruptRun(childSessionId, jobId);
  }

  /** Host-only A2A ingress. The remote-controlled request is intentionally limited to message text; profile,
   * tools, project, handler, origin, and execution provenance all come from the host binding or are minted here. */
  async spawnFromA2AWire(
    request: A2AWireSpawnRequest,
    binding: A2AWireHostBinding,
    callbacks: A2AWireSpawnCallbacks,
  ): Promise<SubAgentSpawnResult> {
    const handlerSeed = typeof binding?.handlerId === "string"
      ? binding.handlerId
      : "invalid-handler";
    const internalOriginSessionId = buildA2AWireInternalOrigin(handlerSeed);
    const rejectedChildSessionId = buildChildSessionId(internalOriginSessionId);
    const messageText = canonicalizeA2AWireMessage(request?.messageText);
    const safeCallbacks = normalizeA2AWireSpawnCallbacks(callbacks);
    const durableLinkBarrier = safeCallbacks?.onDurablyLinked ?? null;
    if (!durableLinkBarrier || !messageText || !isValidA2AWireHostBinding(binding)) {
      return this.failA2AWireRun(
        rejectedChildSessionId,
        "sub-agent A2A wire binding is invalid",
        safeCallbacks ?? undefined,
      );
    }

    return await this.runSpawn(
      {
        title: binding.profile.name.trim(),
        instructions: renderAgentProfilePrompt(binding.profile, messageText),
        // A wire-bound run gets the profile's tools and NOTHING else. A profile that names none grants none: the
        // remote peer chose the profile, so the empty case must not be the one that hands it the whole registry.
        toolScope: binding.profile.sourceTools.length > 0
          ? exactToolScope(binding.profile.sourceTools)
          : DENY_ALL_TOOL_SCOPE,
        originSessionId: internalOriginSessionId,
        projectRoot: binding.project.root,
        ...(binding.project.name ? { projectName: binding.project.name } : {}),
        ...(binding.profile.model ? { profileModel: binding.profile.model } : {}),
        ...(binding.profile.mode ? { profileMode: binding.profile.mode } : {}),
        background: true,
        attended: true,
      },
      safeCallbacks ?? undefined,
      {
        inputOrigin: "agent-message",
        approvalReasonPrefix: A2A_WIRE_APPROVAL_REASON_PREFIX,
        wireBinding: {
          handlerId: binding.handlerId,
          internalOriginSessionId,
        },
      },
      durableLinkBarrier,
    );
  }

  private failA2AWireRun(
    childSessionId: string,
    message: string,
    callbacks?: SubAgentSpawnCallbacks,
  ): SubAgentSpawnResult {
    callbacks?.onError?.(message);
    return this.buildFailureResult(childSessionId, message);
  }

  private buildFailureResult(
    childSessionId: string,
    message: string,
    extra?: Partial<SubAgentSpawnResult>,
  ): SubAgentSpawnResult {
    return {
      summary: message,
      toolCallCount: 0,
      turnCount: 0,
      childSessionId,
      entries: [],
      ok: false,
      error: message,
      ...extra,
    };
  }

  private buildTurnCallbacks(args: {
    transcript: SubAgentTranscriptAccumulator;
    emitActivity: () => void;
    streamEmitter: ReturnType<typeof createCoalescedEmitter>;
    onToolEnd: () => void;
    onAssistantRound: NonNullable<TurnCallbacks["onAssistantRound"]>;
    callbacks: SubAgentSpawnCallbacks | undefined;
  }): TurnCallbacks {
    const { transcript, emitActivity, streamEmitter } = args;
    return {
      onReasoningDelta: (text) => {
        transcript.onReasoningDelta(text);
        streamEmitter.schedule();
      },
      onTextDelta: (text) => {
        transcript.onTextDelta(text);
        streamEmitter.schedule();
      },
      onTextReplaced: (text) => {
        transcript.onTextReplaced(text);
        streamEmitter.schedule();
      },
      onLlmStatus: (status) => {
        if (transcript.onLlmStatus(status)) emitActivity();
      },
      onToolStart: (name, input, meta) => {
        transcript.onToolStart(name, input, meta);
        emitActivity();
      },
      onPermissionReview: (event) => {
        transcript.onPermissionReview(event);
        emitActivity();
      },
      onToolEnd: (name, toolResult, isError, meta, uiPayload, durationMs) => {
        args.onToolEnd();
        transcript.onToolEnd(name, toolResult, isError, meta, uiPayload, durationMs);
        emitActivity();
      },
      onAssistantRound: (round) => {
        args.onAssistantRound(round);
        // The completed round supersedes any queued mid-stream snapshot.
        streamEmitter.cancel();
        transcript.onAssistantRound(
          round.thought,
          round.text,
          round.stopReason,
          round.hasToolCalls,
          round.messageId,
        );
        emitActivity();
      },
      onToolRefused: (name) => args.callbacks?.onToolRefused?.(name),
      onError: (message) => {
        args.callbacks?.onError?.(maskSubAgentText(message));
      },
    };
  }

  /** The caller authorizes the segment and owns durable state. A continuation runs on the
   * restored child without starting another lifecycle or inheriting the original controller. */
  private async runChildTurn(args: {
    child: ConversationLoop;
    trackedRun: TrackedSubAgentRun;
    instructions: string;
    signal: AbortSignal;
    callbacks: SubAgentSpawnCallbacks | undefined;
    unregister: () => void;
    /** Rounds the child may still run, now and later. Undefined: nobody can continue this child. */
    roundsLeft?: number;
    options: Pick<RunTurnOptions,
      "maxRounds" | "claimRound" | "delegatedTask" | "initialGuidance" | "resumeGuidanceReceipts"
      | "a2aCausalContext" | "approvalReasonPrefix" | "inputOrigin">;
    spawn?: {
      input: SubAgentSpawnInput;
      stageScope?: StageSubAgentScope;
      stageChild: boolean;
    };
  }): Promise<SubAgentSpawnResult & { initialProviderUnavailable?: true }> {
    const { child, trackedRun, instructions, signal, callbacks, spawn } = args;
    const { childSessionId } = trackedRun;
    const stageScope = spawn?.stageScope;
    let toolCallCount = 0;
    let turnCount = 0;
    const transcript = new SubAgentTranscriptAccumulator();
    const emitActivity = () => {
      const entries = transcript.snapshot();
      this.updateRun(trackedRun, { entries, toolCallCount, turnCount });
      callbacks?.onActivity?.({ entries, toolCallCount, model: modelOf(child) });
    };
    const streamEmitter = createCoalescedEmitter(emitActivity, STREAM_EMIT_INTERVAL_MS);
    let stopDispatched = false;
    let output: TurnResult | undefined;
    let summary = "";
    let failureReason: string | undefined;
    let ok = false;
    try {
      const options: RunTurnOptions = {
        ...args.options,
        sessionIdOverride: childSessionId,
        spawnDepth: spawn?.stageChild ? 2 : 1,
      };
      if (spawn) {
        const { spawnId, profileMode, ownComputer, originSessionId } = spawn.input;
        await child.fireLifecycleEvent("SubagentStart", { agentId: spawnId, agentType: profileMode });
        if (stageScope) {
          this.stageSubAgentScopes.set(childSessionId, stageScope);
          options.stageSubAgents = true;
        }
        if (ownComputer) {
          options.remoteControllerAuthority = bindRemoteControllerToSession(ownComputer, childSessionId);
          options.userMessageId = originSessionId;
        }
        // A clean end dispatches inside the turn, where a deliberate block can continue the child.
        options.subagentStop = {
          ...(spawnId !== undefined ? { agentId: spawnId } : {}),
          ...(profileMode !== undefined ? { agentType: profileMode } : {}),
          onDispatched: () => { stopDispatched = true; },
        };
      }
      // A cancellation during setup precedes any in-flight turn that abortCurrentTurn could stop.
      output = await child.runTurn(instructions, this.buildTurnCallbacks({
        transcript,
        emitActivity,
        streamEmitter,
        onToolEnd: () => { toolCallCount += 1; },
        onAssistantRound: () => { turnCount += 1; },
        callbacks,
      }), signal, options);
      toolCallCount = output.toolCalls.length;
      summary = output.text;
      const { stopReason, inputRequired } = output;
      if (spawn?.stageChild && (stopReason === "round-cap" || stopReason === "input-required")) {
        failureReason = t("be_agentSpawn.stageContinuationUnavailable");
      } else {
        ok = isSuccessfulSubAgentStopReason(stopReason, inputRequired);
        if (!ok) failureReason = subAgentStopFailureReason(stopReason, summary, spawn ? "run" : "resume");
      }
    } catch (err) {
      summary = signal.aborted ? "sub-agent run interrupted"
        : (err as Error).message ?? (spawn ? "sub-agent run failed" : "sub-agent resume run failed");
      failureReason = summary;
      if (spawn && !signal.aborted) callbacks?.onError?.(maskSubAgentText(summary));
    } finally {
      streamEmitter.cancel();
      if (stageScope) {
        this.stageSubAgentScopes.delete(childSessionId);
        stageScope.stop.abort();
        await Promise.allSettled(stageScope.pending);
      }
      args.unregister();
      if (spawn && !stopDispatched) {
        await child.fireLifecycleEvent("SubagentStop", {
          agentId: spawn.input.spawnId,
          agentType: spawn.input.profileMode,
        });
      }
    }

    if (transcript.finish()) emitActivity();
    // Settle cancellation before yielding to either persistence path. A late interrupt
    // must not win in the extra microtask between this return and the caller's await.
    trackedRun.terminalCommitClaimed = true;
    delete trackedRun.abort;
    const stopReason = signal.aborted ? "interrupted" : output?.stopReason;
    if (signal.aborted) {
      ok = false;
      summary = "sub-agent run interrupted";
      failureReason = summary;
    }
    const suspensionSessionId = spawn ? child.sessionId : childSessionId;
    const initialProviderUnavailable = !spawn && stopReason === "stream-error" && output?.initialProviderUnavailable
      && !output.projectWorkRevoked && toolCallCount === 0 && turnCount === 0;
    // A failed run, and yet one that goes on: the history holds every finished round, so nothing is sent or run again.
    const pausedByProvider = !initialProviderUnavailable && stopReason === "stream-error" && output?.providerFailurePasses === true
      && !output.projectWorkRevoked && args.roundsLeft !== undefined && turnCount < args.roundsLeft;
    return {
      summary,
      toolCallCount,
      turnCount,
      childSessionId,
      entries: transcript.snapshot(),
      ok,
      ...(ok ? {} : { error: failureReason ?? summary }),
      ...(stopReason ? { stopReason } : {}),
      ...(initialProviderUnavailable ? { initialProviderUnavailable: true as const } : {}),
      ...(pausedByProvider
        ? { suspension: { reason: "provider" as const, prompt: PROVIDER_SUSPENSION_PROMPT, resumeId: suspensionSessionId } } : {}),
      ...(spawn && output?.endTrustOrigin ? { endTrustOrigin: output.endTrustOrigin } : {}),
      ...(spawn && output?.onlyFileReads ? { onlyFileReads: true as const } : {}),
      ...(spawn && output?.allToolCallsRefused ? { allToolCallsRefused: true as const } : {}),
      ...(ok && stopReason === "round-cap"
        ? {
            suspension: createBudgetSuspension(suspensionSessionId),
            // Derived compatibility alias for pre-suspension consumers.
            incomplete: true,
          }
        : {}),
      ...(ok && stopReason === "input-required" && output?.inputRequired
        ? { suspension: createQuestionSuspension(suspensionSessionId, output.inputRequired) }
        : {}),
    };
  }

  private async runSpawn(
    input: SubAgentSpawnInput,
    callbacks?: SubAgentSpawnCallbacks,
    executionPolicy?: SubAgentExecutionPolicy,
    durableLinkBarrier?: A2AWireSpawnCallbacks["onDurablyLinked"],
    stageParent?: { stage: StageSubAgentScope; abortSignal?: AbortSignal; activePluginIds: ReadonlySet<string> },
  ): Promise<SubAgentSpawnResult> {
    const inheritedLane = registeredUnattendedStageOf(input.originSessionId);
    if (inheritedLane && input.unattendedStage === undefined) {
      input = { ...input, unattendedStage: { runKey: inheritedLane.runKey, stageId: inheritedLane.stageId } };
    }
    const checkpointChild: { release?: () => void; endLane?: () => void } = {};
    try {
      // Delegated sessions retain content and attendance policy, never the parent's controller binding.
      const inherited = turnExtensionPolicyContext.getStore();
      return await turnExtensionPolicyContext.run(Object.freeze({
        ...inherited,
        allowExternalHooks: inherited?.allowExternalHooks ?? true,
        remoteControllerAuthority: undefined,
        get approvalSurface() { return inherited?.approvalSurface; },
        ...(input.unattendedStage ? { unattendedStage: true as const, headless: true, approvalSurface: "unavailable" as const, withholdSessionAuthority: true, allowExternalHooks: false } : {}),
      }), () => this.runSpawnChild(checkpointChild, input, callbacks, executionPolicy, durableLinkBarrier, stageParent));
    } finally {
      checkpointChild.endLane?.();
      checkpointChild.release?.();
    }
  }

  private async runSpawnChild(
    checkpointChild: { release?: () => void; endLane?: () => void },
    input: SubAgentSpawnInput,
    callbacks?: SubAgentSpawnCallbacks,
    executionPolicy?: SubAgentExecutionPolicy,
    durableLinkBarrier?: A2AWireSpawnCallbacks["onDurablyLinked"],
    stageParent?: { stage: StageSubAgentScope; abortSignal?: AbortSignal; activePluginIds: ReadonlySet<string> },
  ): Promise<SubAgentSpawnResult> {
    const childSessionId = buildChildSessionId(input.originSessionId);
    const parent = input.originSessionId === undefined ? undefined : this.activeChildren.get(input.originSessionId);
    const claimRound = parent?.claimRound ?? (input.unattendedStage ? input.claimRound : undefined);
    if (inheritUnattendedStage(childSessionId, input.originSessionId)) {
      checkpointChild.endLane = () => endUnattendedStage(childSessionId);
    }
    // A child of a scheduled wake turn never reads the woken chat's session allows, also after the wake has ended.
    if (sessionAuthorityWithheld()) withholdSessionAuthorityForLifetime(childSessionId);
    if (executionPolicy && typeof durableLinkBarrier !== "function") {
      return this.failA2AWireRun(
        childSessionId,
        "sub-agent A2A durable link barrier is required",
        callbacks,
      );
    }
    const stageAuthority = input.unattendedStage ? undefined : input.stageSubAgents;
    const bindStageSubAgent = callbacks?.onStageSubAgentLinked;
    if (stageAuthority && (stageAuthority.max !== MAX_STAGE_SUB_AGENTS || !bindStageSubAgent)) {
      throw new Error("Invalid workflow stage sub-agent authority");
    }
    const stageStop = stageAuthority ? new AbortController() : undefined;
    const cancellation = new AbortController();
    const signal = stageParent === undefined ? cancellation.signal : AbortSignal.any([
      cancellation.signal, stageParent.stage.signal, ...(stageParent.abortSignal ? [stageParent.abortSignal] : []),
    ]);
    let childForAbort: ConversationLoop | undefined;
    const trackedRun = this.trackRun({
      spawnId: input.spawnId,
      childSessionId,
      originSessionId: input.originSessionId,
      title: input.title,
      abort: () => {
        stageStop?.abort();
        cancellation.abort();
        childForAbort?.abortCurrentTurn();
      },
      ...(callbacks?.onTerminal ? { onTerminal: callbacks.onTerminal } : {}),
    });
    if (!executionPolicy) {
      try {
        callbacks?.onLinked?.({ childSessionId });
      } catch (error) {
        // A linkage hook that refuses the child (a run's permission scope, for one) ends the run just tracked: it is not left listed as
        // submitted with nothing running it. The refusal still reaches the caller.
        trackedRun.initialMetadataFailed = true;
        this.finalizeRun(trackedRun, this.buildFailureResult(childSessionId, errorMessage(error)));
        throw error;
      }
    }

    const setupResult = (() => {
      try {
        // Resolve the profile's mode → working-posture preamble + round-budget hint. Unknown / absent mode resolves
        // to the inert `default` mode; a non-empty unmatched mode is logged so the audit trail captures the typo.
        const modeResult = resolveAgentMode(input.profileMode);
        if (!modeResult.matched) {
          log.warn(
            "sub-agent: unknown mode '%s' — using default (inert) mode",
            modeResult.requested,
          );
        }

        // Host-assigned round budget. Resolution: an explicit host `maxRounds` wins; otherwise the user's configured budget; otherwise the default. The LLM cannot change this
        // policy because agent_spawn exposes no raw maxTurns field, and the profile's mode carries no budget of its own; see MAX_TURNS_DEFAULT for why the per-mode split was removed.
        const requestedRounds =
          input.maxRounds ?? this.configuredRoundBudget() ?? MAX_TURNS_DEFAULT;
        const cappedRounds = normalizeRoundBudget(requestedRounds);

        const unattended = input.unattendedStage;
        const linkedLane = registeredUnattendedStageOf(childSessionId);
        if (unattended && admittedUnattendedStage(unattended.runKey, unattended.stageId) && !linkedLane) {
          throw new Error("Unattended stage session was not registered");
        }
        const { childDeps, grantedScope } = this.buildChildDeps({
          toolScope: linkedLane && !linkedLane.readOnly && !linkedLane.isolation.proven ? DENY_ALL_TOOL_SCOPE : input.toolScope,
          title: input.title,
          profileModel: input.profileModel,
          includeAgentSend: input.ownComputer === undefined,
          ownComputer: input.ownComputer !== undefined,
          attended: input.attended === true,
          unattendedStage: input.unattendedStage !== undefined,
          unattendedEnvelope: linkedLane && (linkedLane.readOnly || linkedLane.isolation.proven) ? linkedLane.envelope : undefined,
          unattendedReadOnly: linkedLane?.readOnly,
          stageOutputTool: input.stageOutputTool,
          stageFailureTool: input.stageFailureTool,
          stageSpawnEnabled: stageAuthority !== undefined,
          ...(stageParent ? { parentStage: { registry: stageParent.stage.child.deps.toolRegistry, activePluginIds: stageParent.activePluginIds } } : {}),
          approvalProvenance: stageParent ? null : buildSubAgentApprovalProvenance({
            childSessionId,
            originSessionId: input.originSessionId,
            // NOT `instructions`. By the time a profile-based spawn reaches here, `instructions` is the RENDERED prompt; profile body
            // first, the parent's task last; so any bound on it keeps the role charter and drops the task. A charter argues for every call.
            task: input.parentAuthoredTask,
            wireBound: executionPolicy !== undefined,
            background: input.background === true,
          }),
        });

        const stageRoot = boundStageWorkspace(childSessionId);
        if (stageRoot === undefined && input.projectRoot !== undefined && isStageWorkspacesPath(input.projectRoot)) {
          throw new Error("Workflow stage workspace binding is missing");
        }
        if (stageRoot !== undefined) {
          if (input.projectRoot === undefined || !isOwnStageWorkspacePath(childSessionId, input.projectRoot)) {
            throw new Error("Workflow stage workspace binding rejected");
          }
          childDeps.authorizeProject = (root, name) => {
            if (boundStageWorkspace(childSessionId) !== stageRoot || !projectRootEquals(root, stageRoot)
              || !isOwnStageWorkspacePath(childSessionId, stageRoot)) {
              throw new Error("Workflow stage workspace binding rejected");
            }
            return { projectRoot: stageRoot, projectName: name ?? projectBasename(stageRoot), isDefault: false };
          };
        }
        // The other projects of this computer are not part of what was permitted.
        if (input.ownComputer) childDeps.getAdditionalDirectories = () => [];
        childDeps.helpedConversation = input.conversationAnswers;
        const child = new ConversationLoop(childDeps);
        childForAbort = child;
        child.initializeConversation(
          "subagent",
          input.projectRoot
            ? {
                projectRoot: stageRoot ?? input.projectRoot,
                ...(input.projectName ? { projectName: input.projectName } : {}),
              }
            : childDeps.getDefaultProject?.(),
        );
        if (
          (executionPolicy || input.ownComputer)
          && !projectRootEquals(child.getSessionProjectRoot(), input.projectRoot)
        ) {
          throw new Error(
            "sub-agent A2A project binding rejected (a2a-project-binding-rejected)",
          );
        }
        // Bind persistence and tracing to the addressable child id before work.
        child.replaceSessionIdentity(childSessionId);
        // Inherit the parent route. A workflow route names the run project and resolves its window when a card is asked.
        updateApprovalSurface(input.ownComputer
          ? { kind: "attach-focused", sessionId: childSessionId }
          : { kind: "inherit", sessionId: childSessionId, parentSessionId: input.originSessionId });
        child.sessionKind = "subagent";
        child.rebindTracer();
        const modelSource = this.modelSourceOf(input);
        // Its provider is awaited below, and a turn that cannot use it names the model.
        if (modelSource && "picked" in modelSource) void child.restoreConversationRoute(modelSource.picked, { pinned: true }).catch(() => undefined);
        return { ok: true as const, modelSource, modeResult, cappedRounds, grantedScope, child };
      } catch (error) {
        return { ok: false as const, error };
      }
    })();

    if (!setupResult.ok) {
      if (childForAbort) updateApprovalSurface({ kind: "release", sessionId: childForAbort.sessionId });
      trackedRun.initialMetadataFailed = true;
      const interrupted = signal.aborted;
      const message = interrupted
        ? "sub-agent run interrupted"
        : (setupResult.error as Error).message ?? "sub-agent setup failed";
      const result = this.buildFailureResult(childSessionId, message, {
        ...(interrupted ? { stopReason: "interrupted" as const } : {}),
      });
      this.finalizeRun(trackedRun, result);
      if (!interrupted) callbacks?.onError?.(maskSubAgentText(message));
      return result;
    }

    const { modelSource, modeResult, cappedRounds, grantedScope, child } = setupResult;
    // Persist resume metadata alongside the child JSONL before provider validation and the first turn, into the SAME isolated subagent namespace (child loop's MemoryManager). run-turn's saveSession writes the JSONL; this writes the .meta.json sibling. `sessionKind: "subagent"` lets listing/rotation distinguish sub-agent sessions from
    // main/routine. `grantedScope` is the grant as RESOLVED, encoded by the one codec that writes this field, and is the exact set a resume must re-scope to; permission is frozen at spawn, not re-granted on resume. `resumeCount`/`cumulativeRounds` init to 0 for the resume-loop guards. No resume logic here; this is metadata foundation.
    const spawnMetadata: Parameters<MemoryManager["sessions"]["saveSessionMetadata"]>[1] = {
      sessionKind: "subagent",
      ...(executionPolicy
        ? child.getSessionProjectContext()
        : !child.getSessionProjectIsDefault()
          ? child.getSessionProjectContext()
          : {}),
      sourceTools: toPersistedToolScope(grantedScope),
      ...(input.unattendedStage ? { subAgentUnattended: true } : {}),
      ...(input.profileModel !== undefined ? { profileModel: input.profileModel } : {}),
      ...(input.profileMode !== undefined ? { profileMode: input.profileMode } : {}),
      ...(input.originSessionId !== undefined ? { originSessionId: input.originSessionId } : {}),
      ...(executionPolicy
        ? {
            a2aWireHandlerId: executionPolicy.wireBinding.handlerId,
            a2aWireInternalOrigin: executionPolicy.wireBinding.internalOriginSessionId,
          }
        : {}),
      ...(input.toolUseId !== undefined ? { originToolUseId: input.toolUseId } : {}),
      ...(input.spawnId !== undefined ? { spawnId: input.spawnId } : {}),
      subAgentTitle: input.title,
      budgetResumeCount: 0,
      questionAnswerCount: 0,
      // Legacy alias kept in sync during the compatibility window.
      resumeCount: 0,
      cumulativeRounds: 0,
      subAgentTaskState: A2ATaskState.SUBMITTED,
      subAgentSuspensionReason: undefined,
      subAgentSuspensionPrompt: undefined,
    };
    // Register the addressable child before the first asynchronous boundary. Workspace removal snapshots `activeChildren`; registering only after the
    // initial metadata write left a window where a fully-constructed child kept stale project directories but was invisible to live-scope revocation.
    const activeLease = this.registerActiveChild({
      childSessionId,
      originSessionId: input.originSessionId,
      claimRound,
      ...(executionPolicy && input.projectRoot ? { wireProjectRoot: input.projectRoot } : {}),
      title: input.title,
      loop: child,
      background: input.background === true,
    });
    let completedQuestionWait: ActiveSubAgentChild["questionWait"];
    const unregisterSpawnChild = (): void => {
      const active = this.activeChildren.get(childSessionId);
      if (active?.lease === activeLease) {
        completedQuestionWait = active.questionWait;
      }
      this.unregisterActiveChild(childSessionId, activeLease);
    };
    let initialMetadataPersisted = false;
    try {
      await this.deps.subAgentMemoryManager.sessions.saveSessionMetadata(
        childSessionId,
        spawnMetadata,
      );
      initialMetadataPersisted = true;
      checkpointChild.release = await trackCodeCheckpointChild(input.originSessionId, input.conversationAnswers !== undefined);
      if (
        executionPolicy
        && !this.hasAuthoritativeA2AWireProjectBinding(
          childSessionId,
          executionPolicy,
          input.projectRoot,
          A2ATaskState.SUBMITTED,
        )
      ) {
        cancellation.abort();
        throw new Error("sub-agent A2A project binding detached");
      }
      if (executionPolicy) {
        await durableLinkBarrier!({ childSessionId });
        callbacks?.onLinked?.({ childSessionId });
      }
    } catch (err) {
      unregisterSpawnChild();
      if (!initialMetadataPersisted) trackedRun.initialMetadataFailed = true;
      const interrupted = signal.aborted;
      const message = interrupted
        ? "sub-agent run interrupted"
        : initialMetadataPersisted
          ? "sub-agent durable binding failed"
          : childMetadataFailure(err, "sub-agent metadata setup failed");
      const result = this.buildFailureResult(childSessionId, message, {
        ...(interrupted ? { stopReason: "interrupted" as const } : {}),
      });
      if (initialMetadataPersisted) {
        try {
          await persistChildTransition(this.deps.subAgentMemoryManager.sessions, childSessionId, spawnMetadata, {
            subAgentTaskState: projectSubAgentResultState(result),
          });
        } catch {
          // The provider is still blocked; the wire/task owner must reconcile the failed bind.
        }
      }
      this.finalizeRun(trackedRun, result);
      if (!interrupted) callbacks?.onError?.(maskSubAgentText(message));
      return result;
    }

    const metadataForResult = (terminalResult: SubAgentSpawnResult): ChildTransition => ({
      ...routeToKeep(child),
      cumulativeRounds: terminalResult.turnCount,
      subAgentTaskState: projectSubAgentResultState(terminalResult),
      subAgentSuspensionReason: terminalResult.suspension?.reason,
      subAgentSuspensionPrompt: terminalResult.suspension?.prompt,
    });
    const persistFinalResult = async (
      terminalResult: SubAgentSpawnResult,
    ): Promise<SubAgentSpawnResult> => {
      // Pre-loop terminal paths (cancellation/provider setup failure) do not enter runTurn's finally block.
      // Release the same lease here; the helper is idempotent and also preserves any staged question owned by it.
      unregisterSpawnChild();
      // Claim the terminal transition before the first async preparation yield. Cancellation and final persistence therefore have a single winner.
      trackedRun.terminalCommitClaimed = true;
      delete trackedRun.abort;
      let stableResult = await this.prepareQuestionStageForPersistence(
        completedQuestionWait,
        terminalResult,
      );
      let durableTaskState: A2AProjectedTaskState | undefined;
      let durableResult: SubAgentSpawnResult | undefined;
      let expected = spawnMetadata;
      const saveResult = async (next: SubAgentSpawnResult): Promise<void> => {
        expected = await persistChildTransition(
          this.deps.subAgentMemoryManager.sessions, childSessionId, expected, metadataForResult(next),
        );
        durableTaskState = projectSubAgentResultState(next);
        durableResult = next;
      };
      try {
        await saveResult(stableResult);
      } catch (err) {
        if (err instanceof SessionMetadataCorruptError && err.malformedJson && !executionPolicy && !input.ownComputer
          && !input.unattendedStage && !stageParent && !input.stageSubAgents
          && await this.keepCompletedLocalAnswer(trackedRun, stableResult, signal)) return stableResult;
        const interrupted = signal.aborted || err instanceof ChildAlreadyCanceled
          || stableResult.stopReason === "interrupted";
        const message = interrupted
          ? "sub-agent run interrupted"
          : childMetadataFailure(err, "sub-agent metadata update failed");
        stableResult = await this.prepareQuestionStageForPersistence(
          completedQuestionWait,
          this.questionDeliveryFailure(stableResult, message),
        );
        // The stage owns its descendants' effects even when a terminal transcript cannot be saved.
        if (stageParent) await this.cleanupTerminalChildSession(childSessionId, projectSubAgentResultState(stableResult));
        this.finalizeRun(trackedRun, stableResult);
        if (!interrupted) callbacks?.onError?.(maskSubAgentText(message));
        return stableResult;
      }

      if (signal.aborted && stableResult.suspension?.reason === "question") {
        stableResult = await this.prepareQuestionStageForPersistence(
          completedQuestionWait,
          this.questionDeliveryFailure(stableResult, "sub-agent run interrupted"),
        );
        try {
          await saveResult(stableResult);
        } catch {
          stableResult = durableResult ?? stableResult;
          // INPUT_REQUIRED remains durable, but no parent delivery was exposed.
        }
      } else {
        const committed = await this.commitQuestionStageAfterPersistence(
          completedQuestionWait,
          stableResult,
        );
        if (committed !== stableResult) {
          stableResult = committed;
          try {
            await saveResult(stableResult);
          } catch {
            stableResult = durableResult ?? stableResult;
            // The parent delivery failed and the staged envelope was rolled back.
          }
        }
      }

      if (durableTaskState) {
        await this.cleanupTerminalChildSession(childSessionId, durableTaskState);
      }
      this.finalizeRun(trackedRun, stableResult);
      if (!stableResult.ok && stableResult.error?.includes("question delivery")) {
        callbacks?.onError?.(stableResult.error);
      }
      return stableResult;
    };

    if (signal.aborted) {
      const message = "sub-agent run interrupted";
      return await persistFinalResult(this.buildFailureResult(childSessionId, message, {
        stopReason: "interrupted",
      }));
    }
    if (
      executionPolicy
      && !projectRootEquals(child.getSessionProjectRoot(), input.projectRoot)
    ) {
      const message =
        "sub-agent A2A project binding rejected (a2a-project-binding-rejected)";
      callbacks?.onError?.(maskSubAgentText(message));
      return await persistFinalResult(this.buildFailureResult(childSessionId, message));
    }

    if (child.providerPending) await child.whenProviderReady();
    if (!child.hasProvider() && !child.conversationRoute) {
      const message = "sub-agent: LLM provider not configured";
      callbacks?.onError?.(maskSubAgentText(message));
      return await persistFinalResult(this.buildFailureResult(childSessionId, message));
    }
    this.updateRun(trackedRun, { taskState: projectSubAgentRunState("running") });

    // Prepend the mode preamble (posture + auto-skill recommendation) to the instructions. The
    // preamble is empty for the default mode, leaving the profile body to drive the sub-agent unchanged.
    const modePreamble = input.includeModePreamble === false ? "" : buildModePreamble(modeResult.config);
    const initialPrompt = modePreamble
      ? `${modePreamble}\n\n${input.instructions}`
      : input.instructions;
    const stageScope: StageSubAgentScope | undefined = stageStop && stageAuthority && bindStageSubAgent
      ? {
        child, maxRounds: cappedRounds, unattendedStage: input.unattendedStage, hostInputTaint: input.hostInputTaint,
        authority: stageAuthority, bind: bindStageSubAgent, spawned: 0, stop: stageStop,
        signal: AbortSignal.any([signal, stageStop.signal]), pending: new Set(),
      }
      : undefined;

    const result = await this.runChildTurn({
      child,
      trackedRun,
      instructions: initialPrompt,
      signal,
      callbacks,
      unregister: unregisterSpawnChild,
      spawn: { input, stageScope, stageChild: !!stageParent },
      ...(input.continuable && !executionPolicy && !stageParent && !input.unattendedStage ? { roundsLeft: this.cumulativeRoundsCeiling() } : {}),
      options: {
        maxRounds: cappedRounds,
        claimRound,
        ...(modelSource && "delegatedTask" in modelSource ? modelSource : {}),
        ...(executionPolicy
          ? { approvalReasonPrefix: executionPolicy.approvalReasonPrefix }
          : {}),
        // A host caller that quoted file data into the instructions starts the child at that origin; nothing else replaces the default.
        inputOrigin: executionPolicy?.inputOrigin ?? (input.ownComputer ? "own-computer" : input.hostInputTaint ?? "llm-tool-arg"),
      },
    });
    return await persistFinalResult(result);
  }

  /** Resume rehydrates frozen authorization; never consult the current parent registry or grant tools from unreadable metadata.
   * Keep the recursion blocklist and spawnDepth 1, and persist only in the isolated child store.
   * Validate origin binding before loading history; originless IDs require originless callers.
   * Refuse exhausted budgets and concurrent resumes before any turn; file locks alone do not cover load-run-save.
   * The caller supplies the approval title because metadata does not retain it. */
  async resume(
    resumeId: string,
    continuationInstructions: string,
    title: string,
    callbacks?: SubAgentSpawnCallbacks,
    originSessionId?: string,
    spawnId?: string,
    background = false,
    conversationAnswers?: ConversationAnswers,
  ): Promise<SubAgentSpawnResult> {
    return await this.resumeWithPolicy(
      resumeId,
      continuationInstructions,
      title,
      callbacks,
      originSessionId,
      spawnId,
      background,
      undefined,
      conversationAnswers,
    );
  }

  private resolveA2AWireBindingMetadata(
    childSessionId: string,
    handlerId: string,
  ): A2AWireBoundMetadata | null {
    if (!isValidA2AWireId(childSessionId) || !isValidA2AWireHandlerId(handlerId)) return null;
    const meta = metadataIfReadable(this.deps.subAgentMemoryManager.sessions.readSessionMetadataStrict(childSessionId));
    const isDetachedTerminalTask = meta?.projectRoot === undefined
      && meta?.subAgentTaskState !== undefined
      && isA2ATerminalTaskState(meta.subAgentTaskState);
    if (
      !meta
      || meta.sessionKind !== "subagent"
      || !meta.subAgentTitle
      || (!meta.projectRoot && !isDetachedTerminalTask)
      || meta.sourceTools === undefined
      || meta.a2aWireHandlerId !== handlerId
      || !meta.a2aWireInternalOrigin
      || meta.a2aWireInternalOrigin !== meta.originSessionId
    ) {
      return null;
    }
    if (
      !meta.subAgentTaskState
      || (
        meta.subAgentTaskState === A2ATaskState.INPUT_REQUIRED
          ? (
              !meta.subAgentSuspensionReason
              || !meta.subAgentSuspensionPrompt?.trim()
            )
          : (
              meta.subAgentSuspensionReason !== undefined
              || meta.subAgentSuspensionPrompt !== undefined
            )
      )
    ) {
      return null;
    }
    return meta as A2AWireBoundMetadata;
  }

  private hasAuthoritativeA2AWireProjectBinding(
    childSessionId: string,
    executionPolicy: SubAgentExecutionPolicy,
    projectRoot: unknown,
    expectedTaskState: A2AProjectedTaskState,
  ): boolean {
    const meta = this.resolveA2AWireBindingMetadata(
      childSessionId,
      executionPolicy.wireBinding.handlerId,
    );
    return meta !== null
      && meta.a2aWireInternalOrigin
        === executionPolicy.wireBinding.internalOriginSessionId
      && meta.subAgentTaskState === expectedTaskState
      && projectRootEquals(meta.projectRoot, projectRoot);
  }

  private snapshotA2AWireRun(
    childSessionId: string,
    meta: A2AWireBoundMetadata,
  ): A2AWireRunSnapshot {
    const inFlightRun = this.inFlight.get(childSessionId)?.run;
    const trackedRun = inFlightRun ?? this.trackedRuns.get(childSessionId);
    const isDetachedTerminalTask = meta.projectRoot === undefined
      && meta.subAgentTaskState !== undefined
      && isA2ATerminalTaskState(meta.subAgentTaskState);
    if (
      !isDetachedTerminalTask
      && trackedRun
      && !trackedRun.cancellationPersistencePending
      && trackedRun.childSessionId === childSessionId
      && trackedRun.originSessionId === meta.a2aWireInternalOrigin
    ) {
      return {
        childSessionId,
        title: trackedRun.title,
        taskState: trackedRun.taskState,
        updatedAt: trackedRun.updatedAt,
        ...(trackedRun.continuationNotStarted ? { continuationNotStarted: true } : {}),
        ...(trackedRun.summary !== undefined ? { summary: trackedRun.summary } : {}),
        ...(trackedRun.error !== undefined ? { error: trackedRun.error } : {}),
        ...(trackedRun.stopReason !== undefined ? { stopReason: trackedRun.stopReason } : {}),
        ...(trackedRun.suspension !== undefined
          ? { suspension: trackedRun.suspension }
          : {}),
      };
    }

    const taskState = meta.subAgentTaskState ?? A2ATaskState.SUBMITTED;
    const suspension = taskState === A2ATaskState.INPUT_REQUIRED
      && meta.subAgentSuspensionReason
      ? {
          reason: meta.subAgentSuspensionReason,
          ...(meta.subAgentSuspensionPrompt
            ? { prompt: meta.subAgentSuspensionPrompt }
            : {}),
          resumeId: childSessionId,
        }
      : undefined;
    return {
      childSessionId,
      title: maskSubAgentText(meta.subAgentTitle),
      taskState,
      ...(suspension ? { suspension } : {}),
    };
  }

  getA2AWireRunSnapshot(
    childSessionId: string,
    binding: A2AWireResumeBinding,
  ): A2AWireRunSnapshot | null {
    const meta = this.resolveA2AWireBindingMetadata(
      childSessionId,
      binding?.handlerId,
    );
    return meta ? this.snapshotA2AWireRun(childSessionId, meta) : null;
  }

  async cancelA2AWireRun(
    childSessionId: string,
    binding: A2AWireResumeBinding,
  ): Promise<A2AWireCancelResult> {
    const meta = this.resolveA2AWireBindingMetadata(
      childSessionId,
      binding?.handlerId,
    );
    if (!meta) return { ok: false, reason: "task-not-found" };

    const notCancelable = (): A2AWireCancelResult => ({
      ok: false,
      reason: "task-not-cancelable",
      run: this.snapshotA2AWireRun(childSessionId, meta),
    });
    const durableState = meta.subAgentTaskState ?? A2ATaskState.SUBMITTED;
    if (isA2ATerminalTaskState(durableState)) return notCancelable();

    const trackedRun = this.inFlight.get(childSessionId)?.run
      ?? this.trackedRuns.get(childSessionId);
    if (
      trackedRun
      && trackedRun.originSessionId !== meta.a2aWireInternalOrigin
    ) {
      return { ok: false, reason: "task-not-found" };
    }
    const cancellation: ChildTransition = {
      subAgentTaskState: A2ATaskState.CANCELED,
      subAgentSuspensionReason: undefined,
      subAgentSuspensionPrompt: undefined,
    };
    const projectCanceled = (run: NonNullable<typeof trackedRun>): void => {
      delete run.abort;
      this.updateRun(run, {
        taskState: A2ATaskState.CANCELED,
        stopReason: "interrupted",
        suspension: undefined,
      });
    };
    // A pending retry only rewrites; a live child is projected before the write, a waiting one after it.
    let clearPending = trackedRun?.cancellationPersistencePending === true;
    if (!clearPending) {
      if (
        trackedRun?.terminalCommitClaimed
        || (trackedRun && isA2ATerminalTaskState(trackedRun.taskState))
      ) {
        return notCancelable();
      }
      if (trackedRun?.abort) {
        trackedRun.cancellationPersistencePending = true;
        trackedRun.abort();
        projectCanceled(trackedRun);
        clearPending = true;
      } else if (trackedRun && trackedRun.taskState !== A2ATaskState.INPUT_REQUIRED) {
        return notCancelable();
      }
    }

    try {
      await persistChildTransition(this.deps.subAgentMemoryManager.sessions, childSessionId, meta, cancellation);
    } catch {
      return { ok: false, reason: "storage-failed" };
    }
    if (trackedRun && clearPending) trackedRun.cancellationPersistencePending = false;
    else if (trackedRun) projectCanceled(trackedRun);
    await this.cleanupTerminalChildSession(
      childSessionId,
      A2ATaskState.CANCELED,
    );
    return {
      ok: true,
      run: this.snapshotA2AWireRun(childSessionId, { ...meta, ...cancellation }),
    };
  }

  /** Continue a wire-bound task without accepting remote provenance choices. */
  async resumeFromA2AWire(
    request: A2AWireResumeRequest,
    binding: A2AWireResumeBinding,
    callbacks?: SubAgentSpawnCallbacks,
  ): Promise<SubAgentSpawnResult> {
    const messageText = canonicalizeA2AWireMessage(request?.messageText);
    const rawResumeId = request?.resumeId;
    const resumeId = isValidA2AWireId(rawResumeId)
      ? rawResumeId
      : "invalid-a2a-wire-resume";
    const meta = this.resolveA2AWireBindingMetadata(
      resumeId,
      binding?.handlerId,
    );
    if (
      !messageText
      || !meta
    ) {
      return this.failA2AWireRun(
        resumeId,
        "sub-agent A2A wire resume binding is invalid",
        callbacks,
      );
    }

    return await this.resumeWithPolicy(
      resumeId,
      messageText,
      meta.subAgentTitle,
      callbacks,
      meta.a2aWireInternalOrigin,
      undefined,
      true,
      {
        inputOrigin: "agent-message",
        approvalReasonPrefix: A2A_WIRE_APPROVAL_REASON_PREFIX,
        wireBinding: {
          handlerId: binding.handlerId,
          internalOriginSessionId: meta.a2aWireInternalOrigin,
        },
      },
    );
  }

  private async resumeWithPolicy(
    resumeId: string,
    continuationInstructions: string,
    title: string,
    callbacks?: SubAgentSpawnCallbacks,
    originSessionId?: string,
    spawnId?: string,
    background = false,
    executionPolicy?: SubAgentExecutionPolicy,
    conversationAnswers?: ConversationAnswers,
  ): Promise<SubAgentSpawnResult> {
    // In-flight lock: fail-closed if a resume for THIS session is already running. Checked before any load so
    // two concurrent resumes cannot both read the same pre-increment metadata (lost-update on the counters).
    const existing = this.inFlight.get(resumeId);
    if (existing) {
      const message = "sub-agent resume: a resume for this session is already in flight";
      const attempt = this.trackRun({
        spawnId,
        childSessionId: resumeId,
        originSessionId,
        title,
        initialTaskState: A2ATaskState.INPUT_REQUIRED,
        registerChildAlias: false,
        ...(callbacks?.onTerminal ? { onTerminal: callbacks.onTerminal } : {}),
      });
      const result: SubAgentSpawnResult = {
        summary: message,
        toolCallCount: 0,
        turnCount: 0,
        childSessionId: resumeId,
        entries: [],
        ok: false,
        error: message,
      };
      this.finalizeRun(attempt, result);
      callbacks?.onError?.(maskSubAgentText(message));
      return result;
    }

    const attempt: InFlightResumeAttempt & { releaseCheckpointChild?: () => void } = {};
    const inherited = turnExtensionPolicyContext.getStore();
    // A child resumed by a scheduled wake turn keeps the withhold for the rest of its life, like one the wake spawned.
    if (inherited?.withholdSessionAuthority === true) withholdSessionAuthorityForLifetime(resumeId);
    const runPromise = turnExtensionPolicyContext.run(Object.freeze({
      ...inherited,
      allowExternalHooks: inherited?.allowExternalHooks ?? true,
      remoteControllerAuthority: undefined,
      get approvalSurface() { return inherited?.approvalSurface; },
    }), () => this.runResume(
      resumeId,
      continuationInstructions,
      title,
      callbacks,
      originSessionId,
      spawnId,
      background,
      executionPolicy,
      conversationAnswers,
      attempt,
    ));
    attempt.promise = runPromise;
    this.inFlight.set(resumeId, attempt);
    try {
      return await runPromise;
    } finally {
      attempt.releaseCheckpointChild?.();
      this.inFlight.delete(resumeId);
    }
  }

  /** Inner resume body; wrapped by {@link resume} with the in-flight lock. */
  private async runResume(
    resumeId: string,
    continuationInstructions: string,
    title: string,
    callbacks: SubAgentSpawnCallbacks | undefined,
    originSessionId: string | undefined,
    spawnId: string | undefined,
    background: boolean,
    executionPolicy: SubAgentExecutionPolicy | undefined,
    conversationAnswers: ConversationAnswers | undefined,
    attempt: InFlightResumeAttempt & { releaseCheckpointChild?: () => void },
  ): Promise<SubAgentSpawnResult> {
    const cancellation = new AbortController();
    let child: ConversationLoop | null = null;
    const trackedRun = this.trackRun({
      spawnId,
      childSessionId: resumeId,
      originSessionId,
      title,
      initialTaskState: A2ATaskState.INPUT_REQUIRED,
      registerChildAlias: false,
      abort: () => {
        cancellation.abort();
        child?.abortCurrentTurn();
      },
      ...(callbacks?.onTerminal ? { onTerminal: callbacks.onTerminal } : {}),
    });
    let activeLease: symbol | undefined;
    let completedQuestionWait: ActiveSubAgentChild["questionWait"];
    const unregisterResumeChild = (): void => {
      const lease = activeLease;
      if (!lease) {
        if (child) updateApprovalSurface({ kind: "release", sessionId: child.sessionId });
        return;
      }
      const active = this.activeChildren.get(resumeId);
      if (active?.lease === lease) {
        completedQuestionWait = active.questionWait;
      }
      this.unregisterActiveChild(resumeId, lease);
      activeLease = undefined;
    };
    attempt.run = trackedRun;

    const failureResult = (
      message: string,
      extra?: Partial<SubAgentSpawnResult>,
    ): SubAgentSpawnResult => {
      if (cancellation.signal.aborted) {
        return this.buildFailureResult(resumeId, "sub-agent run interrupted", {
          stopReason: "interrupted",
        });
      }
      return this.buildFailureResult(resumeId, message, extra);
    };
    const finishAttemptFailure = (
      message: string,
      extra?: Partial<SubAgentSpawnResult>,
    ): SubAgentSpawnResult => {
      const result = failureResult(message, extra);
      this.finalizeRun(trackedRun, result);
      if (result.stopReason !== "interrupted") callbacks?.onError?.(maskSubAgentText(message));
      return result;
    };

    // Structural policy refusals: retrying the SAME resumeId can never succeed, so each carries the `resumeRefusal: "invalid"` marker that suppresses agent_spawn's retry
    // guidance. Contrast the question-answer length check below, which stays UNMARKED on purpose; fixing the answer and retrying the same id is the correct move there.
    const refuseStructurally = (message: string) =>
      finishAttemptFailure(message, { resumeRefusal: "invalid" });

    if (!isValidSessionId(resumeId)) {
      return refuseStructurally(
        'sub-agent resume: invalid resumeId "' + resumeId + '"',
      );
    }

    {
      const tagged = /^sub-([0-9a-f]{8})-[0-9a-f]{8}-/.exec(resumeId);
      const idTag = tagged?.[1] ?? "";
      // The same derivation `buildChildSessionId` used, so a child spawned without an origin (tag of the empty string) resumes without one.
      if (idTag !== originSessionTag(originSessionId ?? "")) {
        return refuseStructurally(
          "sub-agent resume: resumeId does not belong to this session",
        );
      }
    }

    const read = this.deps.subAgentMemoryManager.sessions.readSessionMetadataStrict(resumeId);
    if ("failure" in read) {
      log.warn({ sessionId: resumeId, reason: read.failure }, "Sub-agent resume metadata read failed");
      if (read.failure === "locked" || read.failure === "unreadable") {
        return finishAttemptFailure(`sub-agent resume: session metadata ${read.failure}; retry later`);
      }
      return refuseStructurally(read.failure === "missing"
        ? 'sub-agent resume: no session metadata for "' + resumeId + '"'
        : `sub-agent resume: session metadata ${read.failure}`);
    }
    const meta = read.metadata;
    if (meta.sessionKind !== "subagent") {
      return refuseStructurally(
        'sub-agent resume: session "' + resumeId
          + '" is not a sub-agent (kind=' + (meta.sessionKind ?? "unknown") + ")",
      );
    }
    if (meta.originSessionId !== originSessionId) {
      return refuseStructurally(
        "sub-agent resume: origin session metadata does not match caller",
      );
    }
    if (meta.subAgentUnattended || registeredUnattendedStageOf(resumeId) || registeredUnattendedStageOf(originSessionId)
      || turnExtensionPolicyContext.getStore()?.unattendedStage === true) {
      return refuseStructurally("sub-agent resume: unattended sessions cannot be resumed");
    }
    const hasWireBinding = meta.a2aWireHandlerId !== undefined
      || meta.a2aWireInternalOrigin !== undefined;
    if (executionPolicy) {
      if (
        meta.a2aWireHandlerId !== executionPolicy.wireBinding.handlerId
        || meta.a2aWireInternalOrigin !== executionPolicy.wireBinding.internalOriginSessionId
        || meta.a2aWireInternalOrigin !== meta.originSessionId
        || !meta.projectRoot
        || meta.sourceTools === undefined
      ) {
        return refuseStructurally(
          "sub-agent resume: A2A wire binding metadata does not match caller",
        );
      }
    } else if (hasWireBinding) {
      return refuseStructurally(
        "sub-agent resume: wire-bound task requires the A2A wire entry point",
      );
    }
    if (
      !isResumableSubAgentTaskState(meta.subAgentTaskState)
      || !meta.subAgentSuspensionReason
    ) {
      return refuseStructurally(
        "sub-agent resume: task is not in INPUT_REQUIRED",
      );
    }
    if (!meta.subAgentTitle) {
      return refuseStructurally(
        "sub-agent resume: missing persisted sub-agent title",
      );
    }
    const persistedResumeReason = meta.subAgentSuspensionReason;
    const canonicalContinuationInstructions = persistedResumeReason === "question"
      ? maskSensitiveData(continuationInstructions).masked.trim()
      : continuationInstructions;
    if (
      persistedResumeReason === "question"
      && (
        canonicalContinuationInstructions.length === 0
        || canonicalContinuationInstructions.length > GUIDE_MAX_CHARS
      )
    ) {
      return finishAttemptFailure(
        "sub-agent resume: question answer must be non-empty and within the message limit",
      );
    }

    const priorTrackedRun = this.trackedRuns.get(resumeId);
    if (priorTrackedRun && isA2ATerminalTaskState(priorTrackedRun.taskState)) {
      return refuseStructurally(
        "sub-agent resume: in-memory task is already terminal",
      );
    }

    trackedRun.title = meta.subAgentTitle;
    this.attachTrackedRunChildAlias(trackedRun);
    callbacks?.onLinked?.({ childSessionId: resumeId });

    let expected = meta;
    const finishAuthorizedFailure = async (
      message: string,
      extra?: Partial<SubAgentSpawnResult>,
    ): Promise<SubAgentSpawnResult> => {
      unregisterResumeChild();
      const result = failureResult(message, extra);
      // Terminal commit point: after this synchronous detach, a late interrupt is rejected and cannot race the single durable terminal write.
      trackedRun.terminalCommitClaimed = true;
      delete trackedRun.abort;
      const taskState = projectSubAgentResultState(result);
      let persisted = false;
      try {
        await persistChildTransition(this.deps.subAgentMemoryManager.sessions, resumeId, expected, {
          subAgentTaskState: taskState,
          subAgentSuspensionPrompt: undefined,
          subAgentSuspensionReason: undefined,
        });
        persisted = true;
      } catch {
        // The in-memory terminal latch prevents a same-process retry.
      }
      if (persisted) {
        if (isA2ATerminalTaskState(taskState)) terminalResumeFailures.add(result);
        await this.cleanupTerminalChildSession(resumeId, taskState);
      }
      this.finalizeRun(trackedRun, result);
      if (result.stopReason !== "interrupted") callbacks?.onError?.(maskSubAgentText(message));
      return result;
    };

    const restoreWaitingAlias = () => {
      if (this.trackedRuns.get(resumeId) !== trackedRun) return;
      if (priorTrackedRun) this.attachTrackedRunChildAlias(priorTrackedRun);
      else this.trackedRuns.delete(resumeId);
    };

    // A failed read before a local turn consumes neither the suspension nor its
    // pending guidance. Only the attempt ends. Cancellation and a committed
    // wire task still go through their existing terminal transition.
    const finishReadFailure = (message: string, resumeRefusal?: "invalid") => {
      if (cancellation.signal.aborted) return finishAuthorizedFailure(message);
      const extra = resumeRefusal ? { resumeRefusal } : undefined;
      if (executionPolicy) return finishAuthorizedFailure(message, { ...extra, continuationNotStarted: true });
      unregisterResumeChild();
      restoreWaitingAlias();
      return finishAttemptFailure(message, extra);
    };

    const legacyResumeCount = meta.resumeCount ?? 0;
    const priorBudgetResumeCount = Math.max(
      meta.budgetResumeCount ?? 0,
      legacyResumeCount,
    );
    const priorQuestionAnswerCount = meta.questionAnswerCount ?? 0;
    const priorCumulativeRounds = meta.cumulativeRounds ?? 0;

    const cumulativeRoundsCeiling = this.cumulativeRoundsCeiling();
    // Same predicate `queueParentMessageToChild` and `agent_list` consult, so what they call "resumable" is exactly what this path will accept.
    const spentAxis = this.spentResumeAxis(meta);
    if (spentAxis === "budget-resumes") {
      return await finishAuthorizedFailure(
        "sub-agent resume: exhausted (budgetResumeCount="
          + priorBudgetResumeCount + " >= " + MAX_RESUMES + ")",
        { resumeRefusal: "exhausted" },
      );
    }
    if (spentAxis === "cumulative-rounds") {
      return await finishAuthorizedFailure(
        "sub-agent resume: cumulative-rounds ceiling reached ("
          + priorCumulativeRounds + " >= " + cumulativeRoundsCeiling + ")",
        { resumeRefusal: "exhausted" },
      );
    }

    // Same resolution as spawn: the user's configured budget, else the default. No per-mode budget exists to consult (see
    // MAX_TURNS_DEFAULT); a resumed agent given 15 rounds because its profile says "explore" would die mid-investigation exactly like the spawn path did.
    const requestedRounds = this.configuredRoundBudget() ?? MAX_TURNS_DEFAULT;
    const remainingRounds = cumulativeRoundsCeiling - priorCumulativeRounds;
    const cappedRounds = Math.max(
      SUBAGENT_MAX_ROUNDS_MIN,
      Math.min(normalizeRoundBudget(requestedRounds), remainingRounds),
    );

    const frozenToolScope = fromPersistedToolScope(
      meta.sourceTools,
      executionPolicy !== undefined,
    );
    if (!frozenToolScope) {
      return await finishAuthorizedFailure(
        'sub-agent resume: session "' + resumeId
          + '" has a missing or empty frozen tool scope; metadata may be corrupted or tampered',
      );
    }
    const { childDeps } = this.buildChildDeps({
      toolScope: frozenToolScope,
      attended: executionPolicy !== undefined,
      title: meta.subAgentTitle,
      profileModel: meta.profileModel,
      // A resumed run's ORIGINAL instructions are not persisted, so the task here is the continuation the parent just wrote; which is
      // the framing this segment of the run is actually working to, and the only parent-authored text that survives the suspension.
      approvalProvenance: buildSubAgentApprovalProvenance({
        childSessionId: resumeId,
        originSessionId,
        // The canonical form, which is what this segment actually runs on: a question-answer resume masks the continuation before using it.
        task: canonicalContinuationInstructions,
        // Both the door this resume came through AND what the session itself records. The guard above already refuses a wire-bound session resumed through the local entry
        // point, so these agree today; but "which door" is an inference and `hasWireBinding` is the fact, and the fact is what decides whether a remote peer wrote this framing.
        wireBound: executionPolicy !== undefined || hasWireBinding,
        background,
      }),
      // Spawn passes this; resume used to omit it, so a re-hydrated child came back WITHOUT the ability to reach its parent unless `agent_send` happened to survive in the persisted scope; and spawn deliberately filters it out of the allowlist before registering it separately, so it
      // usually did not. A resumed sub-agent is the same agent as before the suspension; losing its channel to the parent on re-hydration is a capability regression, not a scope narrowing. This does NOT widen the frozen tool scope: every other tool still comes from persisted metadata.
      includeAgentSend: true,
    });

    childDeps.helpedConversation = conversationAnswers;
    child = new ConversationLoop(childDeps);
    child.replaceSessionIdentity(resumeId);
    // Rebuild the live route for this identity without carrying a window through suspension.
    updateApprovalSurface({ kind: "inherit", sessionId: resumeId, parentSessionId: originSessionId });
    child.sessionKind = "subagent";
    child.rebindTracer();
    if (child.providerPending) await child.whenProviderReady();
    if (!child.hasProvider() && !meta.chatRoute) {
      return await finishAuthorizedFailure(
        "sub-agent resume: LLM provider not configured",
      );
    }
    let loaded: boolean;
    try {
      loaded = await child.loadSession(resumeId, undefined, meta);
    } catch (error) {
      if (!(error instanceof SessionTranscriptCorruptError)) throw error;
      return finishReadFailure("sub-agent resume: damaged session history; original preserved", "invalid");
    }
    if (!loaded) {
      return await finishAuthorizedFailure(
        'sub-agent resume: failed to load session history for "' + resumeId + '"',
      );
    }
    attempt.releaseCheckpointChild = await trackCodeCheckpointChild(originSessionId ?? meta.originSessionId, conversationAnswers !== undefined);
    if (
      executionPolicy
      && !projectRootEquals(child.getSessionProjectRoot(), meta.projectRoot)
    ) {
      return await finishAuthorizedFailure(
        "sub-agent resume: A2A project binding rejected (a2a-project-binding-rejected)",
      );
    }
    if (cancellation.signal.aborted) {
      return await finishAuthorizedFailure("sub-agent run interrupted");
    }
    // A resumed child is live as soon as its loop and project scope exist. Register it before mailbox or metadata I/O so
    // workspace removal cannot snapshot activeChildren in the construction-to-run gap and leave stale directories on the child loop.
    const claimRound = originSessionId === undefined ? undefined : this.activeChildren.get(originSessionId)?.claimRound;
    activeLease = this.registerActiveChild({
      childSessionId: resumeId,
      originSessionId: meta.originSessionId,
      claimRound,
      ...(executionPolicy && meta.projectRoot ? { wireProjectRoot: meta.projectRoot } : {}),
      title: meta.subAgentTitle,
      loop: child,
      background,
    });
    let agentMailboxEntries: A2AAgentMailboxEntry[] = [];
    let agentMailboxApprovalPrefix = persistedResumeReason === "question"
      ? "[Sub-Agent: parent]"
      : undefined;
    let agentMailboxCausalContext: A2AAgentCausalContext | undefined;
    const agentMessageBus = this.deps.agentMessageBus;
    if (agentMessageBus) {
      try {
        agentMailboxEntries = await agentMessageBus.peekRecipientMailbox(resumeId);
      } catch {
        return finishReadFailure("sub-agent resume: agent mailbox read failed");
      }
      if (agentMailboxEntries.length > 0) {
        if (agentMailboxEntries.some((entry) =>
          entry.envelope.originSessionId !== meta.originSessionId
          || entry.envelope.recipientChildSessionId !== resumeId)) {
          return await finishAuthorizedFailure(
            "sub-agent resume: agent mailbox origin validation failed",
          );
        }
        const joined = agentMailboxEntries
          .map((entry) => entry.formattedText)
          .join("\n\n");
        if (joined.length > GUIDE_JOINED_MAX_CHARS) {
          return await finishAuthorizedFailure(
            "sub-agent resume: agent mailbox guidance exceeds host limit",
          );
        }
        const causalContext = causalContextForEnvelopes(
          resumeId,
          agentMailboxEntries.map((entry) => entry.envelope),
        );
        if (!causalContext) {
          return await finishAuthorizedFailure(
            "sub-agent resume: agent mailbox causal context is invalid",
          );
        }
        const approvalLabels = new Set([
          ...(agentMailboxApprovalPrefix ? [agentMailboxApprovalPrefix] : []),
          ...agentMailboxEntries.map((entry) => entry.approvalLabel),
        ],
        );
        agentMailboxApprovalPrefix = approvalLabels.size === 1
          ? approvalLabels.values().next().value
          : "[Sub-Agent: multiple sources]";
        agentMailboxCausalContext = causalContext;
      }
    }
    // Parent directives queued while this child was suspended. They ride the SAME initial-guidance channel as sibling mail; one injection path,
    // one joined bound; and carry no A2A causal context: the parent is this run's own principal, not a peer whose hop has to be accounted for.
    let parentDirectiveEntries: ParentDirectiveEntry[] = [];
    const parentDirectiveMailbox = this.deps.parentDirectiveMailbox;
    // A resume with no origin (host-internal callers) addresses no parent, so there is no authority under which a stored directive could be delivered.
    if (parentDirectiveMailbox && originSessionId) {
      try {
        // The caller's origin, which the gate above already proved equal to the persisted `meta.originSessionId`:
        // a directive is delivered on the authority of the parent asking for this resume, not on its own claim.
        parentDirectiveEntries = await parentDirectiveMailbox.peek(
          resumeId,
          originSessionId,
        );
      } catch {
        return finishReadFailure("sub-agent resume: parent directive read failed");
      }
    }
    // Already-sent text stays in the prefix. Retain pending sibling envelopes
    // for approval labels and causal checks until the segment actually succeeds.
    const delivered = new Set<string>();
    if (!executionPolicy && (agentMailboxEntries.length || parentDirectiveEntries.length)) {
      for (const { role, meta: row } of child.getHistory().getMessages()) {
        if (role === "user" && row?.failedTurn && row.hostInputKind === "guidance" && Array.isArray(row.resumeGuidanceReceipts)) {
          for (const receipt of row.resumeGuidanceReceipts) delivered.add(receipt);
        }
      }
    }
    const queued = [
      ...agentMailboxEntries.map(entry => ({ source: "peer", id: entry.id, text: entry.formattedText })),
      ...parentDirectiveEntries.map(entry => ({ source: "parent", id: entry.id, text: entry.text })),
    ];
    if (queued.map(entry => entry.text).join("\n\n").length > GUIDE_JOINED_MAX_CHARS) {
      return await finishAuthorizedFailure(
        "sub-agent resume: injected guidance exceeds host limit",
      );
    }
    const pending = queued.map(({ source, id, text }) => ({ receipt: sha256Hex(JSON.stringify([source, id, text])), text }))
      .filter(entry => entry.text && !delivered.has(entry.receipt));
    const initialGuidance = pending.map(entry => entry.text).join("\n\n");
    if (cancellation.signal.aborted) {
      return await finishAuthorizedFailure("sub-agent run interrupted");
    }
    if (
      executionPolicy
      && !projectRootEquals(child.getSessionProjectRoot(), meta.projectRoot)
    ) {
      return await finishAuthorizedFailure(
        "sub-agent resume: A2A project binding rejected (a2a-project-binding-rejected)",
      );
    }

    // A local child's live scope may already have fallen back during mailbox I/O.
    // Require the locked record to be detached too. Wire tasks never change roots.
    if (!executionPolicy && meta.projectRoot && child.getSessionProjectIsDefault()
      && !projectRootEquals(child.getSessionProjectRoot(), meta.projectRoot)) {
      expected = { ...meta, projectRoot: undefined, projectName: undefined };
    }
    this.updateRun(trackedRun, {
      taskState: A2ATaskState.WORKING,
      status: subAgentRunStatusFromTaskState(A2ATaskState.WORKING),
    });
    try {
      expected = await persistChildTransition(this.deps.subAgentMemoryManager.sessions, resumeId, expected, {
        subAgentTaskState: A2ATaskState.WORKING,
        subAgentSuspensionPrompt: undefined,
        subAgentSuspensionReason: undefined,
      });
    } catch (err) {
      if (err instanceof ChildAlreadyCanceled) cancellation.abort();
      return await finishAuthorizedFailure(
        childMetadataFailure(err, "sub-agent resume metadata start failed"),
      );
    }
    if (
      executionPolicy
      && !this.hasAuthoritativeA2AWireProjectBinding(
        resumeId,
        executionPolicy,
        meta.projectRoot,
        A2ATaskState.WORKING,
      )
    ) {
      cancellation.abort();
      return await finishAuthorizedFailure("sub-agent run interrupted");
    }
    if (cancellation.signal.aborted) {
      return await finishAuthorizedFailure("sub-agent run interrupted");
    }
    callbacks?.onReady?.({ childSessionId: resumeId });

    const { initialProviderUnavailable, ...attemptResult } = await this.runChildTurn({
      child,
      trackedRun,
      instructions: canonicalContinuationInstructions,
      signal: cancellation.signal,
      callbacks,
      unregister: unregisterResumeChild,
      ...(executionPolicy ? {} : { roundsLeft: remainingRounds }),
      options: {
        maxRounds: cappedRounds,
        claimRound,
        ...(initialGuidance.length > 0 ? { initialGuidance } : {}),
        ...(!executionPolicy && pending.length ? { resumeGuidanceReceipts: pending.map(entry => entry.receipt) } : {}),
        ...(agentMailboxCausalContext
          ? { a2aCausalContext: agentMailboxCausalContext }
          : {}),
        ...(executionPolicy
          ? { approvalReasonPrefix: executionPolicy.approvalReasonPrefix }
          : agentMailboxApprovalPrefix
            ? { approvalReasonPrefix: agentMailboxApprovalPrefix }
            : {}),
        inputOrigin: executionPolicy?.inputOrigin
          ?? (persistedResumeReason === "question" || agentMailboxEntries.length > 0
            ? "agent-message"
            : "llm-tool-arg"),
      },
    });
    // The attempt failed; the waiting child did not run. Reopen only after the same
    // binding is still authoritative under the metadata lock. Never replay a request.
    if (initialProviderUnavailable && !executionPolicy && !cancellation.signal.aborted) {
      try {
        await persistChildTransition(this.deps.subAgentMemoryManager.sessions, resumeId, expected, {
          subAgentTaskState: A2ATaskState.INPUT_REQUIRED,
          subAgentSuspensionReason: meta.subAgentSuspensionReason,
          subAgentSuspensionPrompt: meta.subAgentSuspensionPrompt,
        });
      } catch (err) {
        if (err instanceof ChildAlreadyCanceled) cancellation.abort();
        const failed = await finishAuthorizedFailure(childMetadataFailure(err, "sub-agent resume metadata update failed"));
        // Even if the terminal write failed, WORKING is not a resumable state.
        terminalResumeFailures.add(failed);
        return failed;
      }
      restoreWaitingAlias();
      this.finalizeRun(trackedRun, attemptResult);
      return attemptResult;
    }
    let result: SubAgentSpawnResult = attemptResult;
    const segmentRounds = result.turnCount;
    result = await this.prepareQuestionStageForPersistence(
      completedQuestionWait,
      result,
    );

    const nextBudgetResumeCount = priorBudgetResumeCount
      + (result.ok && persistedResumeReason === "budget" ? 1 : 0);
    const nextQuestionAnswerCount = priorQuestionAnswerCount
      + (result.ok && persistedResumeReason === "question" ? 1 : 0);
    const metadataForResult = (terminalResult: SubAgentSpawnResult): ChildTransition => ({
      ...routeToKeep(child),
      budgetResumeCount: nextBudgetResumeCount,
      questionAnswerCount: nextQuestionAnswerCount,
      resumeCount: nextBudgetResumeCount,
      cumulativeRounds: priorCumulativeRounds + segmentRounds,
      subAgentTaskState: projectSubAgentResultState(terminalResult),
      subAgentSuspensionReason: terminalResult.suspension?.reason,
      subAgentSuspensionPrompt: terminalResult.suspension?.prompt,
    });
    let durableTaskState: A2AProjectedTaskState | undefined;
    let durableResult: SubAgentSpawnResult | undefined;
    const saveResult = async (next: SubAgentSpawnResult): Promise<void> => {
      expected = await persistChildTransition(
        this.deps.subAgentMemoryManager.sessions, resumeId, expected, metadataForResult(next),
      );
      durableTaskState = projectSubAgentResultState(next);
      if (!next.ok && isA2ATerminalTaskState(durableTaskState)) terminalResumeFailures.add(next);
      durableResult = next;
    };

    try {
      await saveResult(result);
    } catch (err) {
      if (err instanceof SessionMetadataCorruptError && err.malformedJson && !executionPolicy
        && await this.keepCompletedLocalAnswer(trackedRun, result, cancellation.signal)) return result;
      const interrupted = cancellation.signal.aborted || err instanceof ChildAlreadyCanceled;
      const message = interrupted
        ? "sub-agent run interrupted"
        : childMetadataFailure(err, "sub-agent resume metadata update failed");
      result = await this.prepareQuestionStageForPersistence(
        completedQuestionWait,
        this.questionDeliveryFailure(result, message),
      );
      try {
        await saveResult(result);
      } catch {
        // WORKING remains durable and therefore non-resumable.
      }
      if (durableTaskState) {
        await this.cleanupTerminalChildSession(resumeId, durableTaskState);
      }
      this.finalizeRun(trackedRun, result);
      if (result.stopReason !== "interrupted") callbacks?.onError?.(maskSubAgentText(message));
      return result;
    }

    if (cancellation.signal.aborted && result.stopReason !== "interrupted") {
      result = await this.prepareQuestionStageForPersistence(
        completedQuestionWait,
        this.questionDeliveryFailure(result, "sub-agent run interrupted"),
      );
      try {
        await saveResult(result);
      } catch {
        result = durableResult ?? result;
        // The already-persisted state remains authoritative and no stage commits.
      }
    } else {
      const committed = await this.commitQuestionStageAfterPersistence(
        completedQuestionWait,
        result,
      );
      if (committed !== result) {
        result = committed;
        try {
          await saveResult(result);
        } catch {
          result = durableResult ?? result;
          // The staged envelope was rolled back before this terminal projection.
        }
      }
    }

    // The SIBLING mailbox deliberately keeps the narrower rule: a peer's message rides an at-least-once lane whose entry also carries the causal context and force-ask label governing
    // the segment, and retaining it on a round-cap is what carries that governance into the continuation. See the "retains idle sibling mailbox delivery" case in subagent-resume.test.ts.
    if (
      agentMessageBus
      && agentMailboxEntries.length > 0
      && result.ok
      && (result.stopReason === "end_turn" || result.stopReason === "input-required")
    ) {
      try {
        const removed = await agentMessageBus.acknowledgeRecipientMailbox(
          resumeId,
          agentMailboxEntries,
        );
        if (removed !== agentMailboxEntries.length) {
          log.warn(
            "sub-agent resume: agent mailbox acknowledgement mismatch for %s",
            resumeId,
          );
        }
      } catch {
        log.warn("sub-agent resume: agent mailbox acknowledgement failed for %s", resumeId);
      }
    }
    // A parent directive is consumed when the turn that carried it reached a conclusion; INCLUDING a round-cap (see `resumeSegmentConsumedGuidance`). It carries no causal context and no force-ask label, so unlike the sibling
    // entry above there is nothing in it that a continuation still needs; re-injecting it would only replay the parent's one message at the top of every remaining segment. A run that failed or was interrupted acknowledges nothing.
    if (
      parentDirectiveMailbox
      && parentDirectiveEntries.length > 0
      && resumeSegmentConsumedGuidance(result)
    ) {
      try {
        const removed = await parentDirectiveMailbox.acknowledge(
          resumeId,
          parentDirectiveEntries.map((entry) => entry.id),
        );
        if (removed !== parentDirectiveEntries.length) {
          log.warn(
            "sub-agent resume: parent directive acknowledgement mismatch for %s",
            resumeId,
          );
        }
      } catch {
        log.warn(
          "sub-agent resume: parent directive acknowledgement failed for %s",
          resumeId,
        );
      }
    }
    if (durableTaskState) {
      await this.cleanupTerminalChildSession(resumeId, durableTaskState);
    }
    this.finalizeRun(trackedRun, result);
    return result;
  }
}
