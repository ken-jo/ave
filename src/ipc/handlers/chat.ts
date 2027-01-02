import { randomUUID } from "node:crypto";
import { parseTypedAddresses } from "../../shared/typed-own-address.js";
import type { ConversationInputAdmission } from "./conversation-input.js";
import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";
// Shared chat handlers remain transport-independent; wrappers own sender and gesture validation.
import { withLocalityDecision } from "../../shared/local-path-io.js";
import { MAIN_CHAT_GROUP_ID } from "../../contract/app-contract.js";
import type { VerifiedUserKeyboardIntent } from "../../shared/keyboard-intent.js";
import type { ChatInputOrigin, ChatSendPayload, InputAdmission, RemoteControllerAuthority } from "../../shared/chat-origin.js";
import {
  INPUT_ATTESTATION_REFUSED,
  InputAttestationError,
  isChatSendInputOrigin,
  isChatSendRequestId,
  isRemoteControllerAuthorityCurrent,
  isUserKeyboardOrigin,
} from "../../shared/chat-origin.js";
import { normalizeLocalUserContentParts } from "../../main/subscription-attachment-input.js";
import type { ActiveRolePrompt } from "../../data/role-presets.js";
import { PERSONA_PROMPT_ID_ALLOWLIST } from "../../main/persona-prompt-store.js";
import { redactForLLM } from "../../audit/dlp-filter.js";
import { redactOutgoingContent } from "../../audit/outgoing-dlp.js";
import type { GenericMessage } from "../../engine/llm/types.js";
import { serializeHistoryMessage } from "../../shared/chat-history.js";
import type { LiveChatHistory, RestoredSubAgentRow, SavedChatHistory } from "../../shared/chat-history-types.js";
import type { TurnResult } from "../../engine/conversation-loop.js";
import type { ParentMailboxEntry } from "../../engine/subagent-message-mailbox.js";
import type { SubAgentRunner } from "../../engine/subagent-runner.js";
import { wrapChildReportForParentJudgment } from "../../engine/a2a-subagent-message-codec.js";
import { parseStagedEnvelope, stagedOriginForInput } from "../../shared/staged-origins.js";
import { agentPluginPromptEnvelopeSource } from "../../shared/agent-plugin-prompt.js";
import {
  isSessionFamily,
  isSessionListKindFilter,
  SESSION_LIST_MAX_LIMIT,
  type SessionFamily,
  type SessionListRow,
  type SessionListResult,
  type SessionSidebarQuery,
} from "../../shared/session-lookup.js";
import type { IpcDeps } from "../types.js";
import { createLogger } from "../../lib/logger.js";
import { isValidSessionId } from "../../shared/session-id.js";
import { isSuggestionsSession } from "../../shared/suggestions-session.js";
import { MAX_PROJECT_NAME_CHARS, MAX_PROJECT_ROOT_CHARS, sessionFamilyOf, toSessionListRow, type SessionListEntry } from "../../memory/session-repository.js";
import type { SessionKind } from "../../shared/session-lookup.js";
import { resolveAuthorizedWorkspaceProject } from "../../main/project-root-authorization.js";
import { projectRootEquals, projectRootKey } from "../../shared/project-identity.js";
import { isDefaultWorkspaceRoot } from "../../main/default-workspace-root.js";
import { expandFileMentionContext } from "./file-mention-context.js";
import {
  deferTurnCompletion,
  runStreamedTurn,
  type ConversationStreamEventSink,
} from "./chat-stream.js";
import { metadataIfReadable } from "../../memory/session-metadata-read.js";

const log = createLogger("chat");

const ACKNOWLEDGING_STOP_REASON = "end_turn";

export interface ParentMailboxTurn {
  parentSessionId: string;
  entryIds: string[];
  /** The id the receiving turn stamps on the row carrying these reports; a row still held counts as delivered. */
  hostInjectionId: string;
  initialGuidance: string;
  displayText: string;
  /** Absent when `reportsOnlyFileReads` says that the reports hold nothing but what files gave. */
  approvalReasonPrefix?: string;
  reportsOnlyFileReads?: true;
  childTitle?: string;
}

interface ParentMailboxRunner {
  // Snapshot also acknowledges reports already consumed through agent_status so they cannot be injected twice.
  peekParentMailbox(parentSessionId: string): Promise<ParentMailboxEntry[]>;
  acknowledgeParentMailbox(parentSessionId: string, entryIds: readonly string[]): Promise<unknown>;
  holdsOnlyFileReads?(entryIds: readonly string[]): boolean;
}

function getParentMailboxRunner(deps: IpcDeps): ParentMailboxRunner | undefined {
  const runner = deps.getSubAgentRunner?.() as Partial<ParentMailboxRunner> | undefined;
  return runner
    && typeof runner.peekParentMailbox === "function"
    && typeof runner.acknowledgeParentMailbox === "function"
    ? runner as ParentMailboxRunner
    : undefined;
}

function mailboxApprovalPrefix(entries: readonly ParentMailboxEntry[]): string {
  const labels = [...new Set(entries.map((entry) => entry.approvalLabel))];
  return labels.length === 1 ? labels[0]! : "[Sub-Agent: multiple sources]";
}

// Snapshot without switching sessions; durable entries remain until the receiving turn acknowledges them.
export async function prepareParentMailboxTurn(deps: IpcDeps): Promise<ParentMailboxTurn | null> {
  const { conversationLoop } = deps;
  if (conversationLoop.getSessionKind() !== "main") return null;
  const parentSessionId = conversationLoop.getSessionId();
  const runner = getParentMailboxRunner(deps);
  if (!runner) return null;

  let entries: ParentMailboxEntry[];
  try {
    entries = await runner.peekParentMailbox(parentSessionId);
  } catch {
    logPermissionEvent("subagent_mailbox_peek_failed", { sessionId: permissionLogId(parentSessionId, "session") }, "warn");
    return null;
  }
  if (
    entries.length === 0
    || conversationLoop.getSessionKind() !== "main"
    || conversationLoop.getSessionId() !== parentSessionId
  ) {
    return null;
  }

  const childTitles = [...new Set(entries.map((entry) => entry.childTitle))];
  const singleChildTitle = childTitles.length === 1
    && typeof childTitles[0] === "string"
    && childTitles[0].length > 0
    ? childTitles[0]
    : undefined;
  return {
    parentSessionId,
    entryIds: entries.map((entry) => entry.id),
    hostInjectionId: randomUUID(),
    // Wrap reports at consumption, never persistence, so each path adds one host instruction.
    initialGuidance: wrapChildReportForParentJudgment(
      entries.map((entry) => entry.formattedText).join("\n\n"),
    ),
    displayText: entries.map((entry) => entry.formattedText).join("\n\n"),
    ...(runner.holdsOnlyFileReads?.(entries.map((entry) => entry.id)) === true
      ? { reportsOnlyFileReads: true as const } : { approvalReasonPrefix: mailboxApprovalPrefix(entries) }),
    ...(singleChildTitle !== undefined ? { childTitle: singleChildTitle } : {}),
  };
}

/** Acknowledge the reports a turn delivered: it ended normally, or history still holds the row that carried them (a
 * failed turn keeps a row its sent request carried, so the model has seen the reports and must not get them again).
 * `result` is null when the turn threw. */
export async function acknowledgeParentMailboxAfterTurn(
  deps: IpcDeps,
  mailboxTurn: ParentMailboxTurn | null,
  result: TurnResult | null,
): Promise<void> {
  if (!mailboxTurn || result?.route === "command") return;
  if (deps.conversationLoop.getSessionId() !== mailboxTurn.parentSessionId) return;
  if (
    result?.stopReason !== ACKNOWLEDGING_STOP_REASON
    && !deps.conversationLoop.holdsHostInjection(mailboxTurn.hostInjectionId)
  ) return;
  const runner = getParentMailboxRunner(deps);
  if (!runner) return;
  try {
    await runner.acknowledgeParentMailbox(mailboxTurn.parentSessionId, mailboxTurn.entryIds);
  } catch {
    logPermissionEvent("subagent_mailbox_ack_failed", { sessionId: permissionLogId(mailboxTurn.parentSessionId, "session") }, "warn");
  }
}

export interface ChatSessionProjectPayload {
  projectRoot?: string;
  projectName?: string;
}

function normalizeProjectString(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxChars) : undefined;
}

export function parseChatSessionProjectPayload(raw: unknown): ChatSessionProjectPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const projectRoot = normalizeProjectString(record.projectRoot, MAX_PROJECT_ROOT_CHARS);
  const projectName = normalizeProjectString(record.projectName, MAX_PROJECT_NAME_CHARS);
  return {
    ...(projectRoot ? { projectRoot } : {}),
    ...(projectName ? { projectName } : {}),
  };
}

export function defaultWorkspaceProjectPayload(defaultWorkspaceRoot = process.cwd()): ChatSessionProjectPayload {
  const projectRoot = normalizeProjectString(defaultWorkspaceRoot, MAX_PROJECT_ROOT_CHARS);
  // Resolve default-project identity centrally so ambient workspace names cannot leak into project labels.
  return {
    ...(projectRoot ? { projectRoot } : {}),
    projectName: "default",
  };
}

export function resolveChatNewProjectPayload(raw: unknown, defaultWorkspaceRoot = process.cwd()): ChatSessionProjectPayload {
  const parsed = parseChatSessionProjectPayload(raw);
  if (parsed.projectRoot) return parsed;
  return defaultWorkspaceProjectPayload(defaultWorkspaceRoot);
}

function normalizePersonaPromptId(
  inputOrigin: ChatInputOrigin,
  value: unknown,
): { ok: true; personaPromptId?: string } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true };
  if (inputOrigin !== "user-keyboard") {
    return { ok: false, error: "persona-prompt-origin-restricted" };
  }
  if (typeof value !== "string") return { ok: false, error: "invalid-persona-prompt-id" };
  const id = value.trim();
  if (!PERSONA_PROMPT_ID_ALLOWLIST.test(id) || id === "default") {
    return { ok: false, error: "invalid-persona-prompt-id" };
  }
  return { ok: true, personaPromptId: id };
}

export function personaPromptIdFromUserMessage(
  message: GenericMessage | undefined,
): { ok: true; personaPromptId?: string } | { ok: false; error: string } {
  if (!message || message.role !== "user") return { ok: true };
  const value = message.meta?.activePersonaPrompt;
  if (value === undefined || value === null) return { ok: true };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: "invalid-persona-prompt-id" };
  }
  return normalizePersonaPromptId("user-keyboard", (value as { id?: unknown }).id);
}

export async function resolvePersonaRolePrompt(
  personaPromptStore: IpcDeps["personaPromptStore"],
  personaPromptId: string | undefined,
  workspace?: string,
): Promise<{ ok: true; rolePrompt?: ActiveRolePrompt } | { ok: false; error: string }> {
  if (!personaPromptId) return { ok: true };
  if (!personaPromptStore) return { ok: false, error: "persona-prompt-not-found" };
  try {
    const prompt = await personaPromptStore.get(personaPromptId, workspace);
    if (!prompt) return { ok: false, error: "persona-prompt-not-found" };
    return {
      ok: true,
      rolePrompt: {
        id: prompt.id,
        name: prompt.name,
        systemPromptAdd: prompt.systemPromptAdd,
        ...(prompt.origin ? { origin: prompt.origin } : {}),
      },
    };
  } catch {
    return { ok: false, error: "invalid-persona-prompt-id" };
  }
}

// Validate and normalize untrusted multipart IPC entries before provider mapping.
export function validateUserContentParts(
  raw: unknown,
): import("../../engine/llm/types.js").UserContentPart[] | undefined {
  return normalizeLocalUserContentParts(raw);
}

export function parseChatSendPayload(
  payload: unknown,
): { ok: true; payload: ChatSendPayload } | { ok: false; error: string } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, error: "invalid-payload" };
  }
  const candidate = payload as {
    input?: unknown;
    sendRequestId?: unknown;
    expectedSessionId?: unknown;
    attachments?: unknown;
    inputOrigin?: unknown;
    userActivation?: unknown;
    personaPromptId?: unknown;
    pluginPromptId?: unknown;
    suggested?: unknown;
    typedAddresses?: unknown;
  };
  if (typeof candidate.input !== "string") {
    return { ok: false, error: "invalid-input" };
  }
  if (candidate.sendRequestId !== undefined && !isChatSendRequestId(candidate.sendRequestId)) {
    return { ok: false, error: "invalid-input" };
  }
  if (candidate.expectedSessionId !== undefined
    && (typeof candidate.expectedSessionId !== "string" || candidate.expectedSessionId.trim().length === 0)) {
    return { ok: false, error: "invalid-input" };
  }
  if (!isChatSendInputOrigin(candidate.inputOrigin)) {
    return { ok: false, error: "missing-input-origin" };
  }
  if (candidate.inputOrigin === "user-keyboard" && candidate.userActivation !== true) {
    return { ok: false, error: "user-keyboard-required" };
  }
  // Bind every claimed staged origin to its canonical envelope before execution.
  const stagedKind = stagedOriginForInput(candidate.inputOrigin);
  if (stagedKind) {
    const enveloped = candidate.input.trimStart().match(stagedKind.envelopePrefixPattern);
    if (!enveloped) {
      return { ok: false, error: stagedKind.missingEnvelopeError };
    }
  } else {
    // Reject staged envelopes claiming keyboard origin or their force-ask and untrusted framing would disappear.
    if (parseStagedEnvelope(candidate.input)) {
      // Use a distinct unexpected-envelope code; user-pasted provenance headers are not missing envelopes.
      return { ok: false, error: "origin-envelope-mismatch" };
    }
  }
  const personaPrompt = normalizePersonaPromptId(candidate.inputOrigin, candidate.personaPromptId);
  if (!personaPrompt.ok) return { ok: false, error: personaPrompt.error };
  // A template selection means something only on a plugin-prompt send; any other shape is dropped and scopes nothing.
  const pluginPromptId = candidate.inputOrigin === "plugin-prompt-emitted"
    && typeof candidate.pluginPromptId === "string" && PLUGIN_PROMPT_ID.test(candidate.pluginPromptId)
    ? candidate.pluginPromptId : undefined;
  return {
    ok: true,
    payload: {
      input: candidate.input,
      ...(typeof candidate.sendRequestId === "string" ? { sendRequestId: candidate.sendRequestId } : {}),
      ...(candidate.suggested === true ? { suggested: true as const } : {}),
      ...(candidate.typedAddresses === undefined ? {} : { typedAddresses: parseTypedAddresses(candidate.typedAddresses) }),
      ...(candidate.expectedSessionId === undefined ? {} : { expectedSessionId: candidate.expectedSessionId }),
      attachments: candidate.attachments,
      inputOrigin: candidate.inputOrigin,
      ...(candidate.userActivation === true ? { userActivation: true } : {}),
      ...(personaPrompt.personaPromptId ? { personaPromptId: personaPrompt.personaPromptId } : {}),
      ...(pluginPromptId ? { pluginPromptId } : {}),
    },
  };
}

const PLUGIN_PROMPT_ID = /^(?:extension|agent-plugin|local):[a-z][a-z0-9-]{0,62}:[a-z][a-z0-9-]{0,62}$/u;

// Explicit host configuration: the plugin of an installed extension template the user picked, bound to the envelope that template
// produces. Unknown templates, package templates without a runtime plugin, or a mismatched envelope scope nothing.
function resolvePluginPromptScope(
  personaPromptStore: IpcDeps["personaPromptStore"],
  pluginPromptId: string | undefined,
  input: string,
): ReadonlySet<string> | undefined {
  if (!pluginPromptId || !personaPromptStore) return undefined;
  const template = personaPromptStore.listTemplates().find((entry) => entry.id === pluginPromptId);
  if (!template || !template.id.startsWith("extension:")) return undefined;
  if (parseStagedEnvelope(input)?.source !== agentPluginPromptEnvelopeSource(template)) return undefined;
  return new Set([template.packageName]);
}

export function sanitizeOutgoingInput(
  settingsService: IpcDeps["settingsService"],
  sink: ConversationStreamEventSink,
  input: string,
): string {
  const result = redactOutgoingContent(settingsService, input, undefined);
  if (result.totalCount > 0) sink({ kind: "privacy.redacted", count: result.totalCount, byKind: result.counts });
  return result.input;
}

/** Display text is a second projection of input already checked and reported at the send boundary. */
export function redactOutgoingDisplayText(settingsService: IpcDeps["settingsService"], text: string): string {
  return settingsService.get("privacy")?.piiRedactEnabled ? redactForLLM(text).redacted : text;
}

export async function markMainActiveAfterTurn(
  deps: IpcDeps,
  input: string,
  inputOrigin: ChatInputOrigin,
): Promise<void> {
  const { conversationLoop, memoryManager } = deps;
  if (conversationLoop.getSessionKind() !== "main") return;
  // Only the primary tile updates next-launch resume state; other tiles must not overwrite it.
  if (deps.chatGroupId !== undefined && deps.chatGroupId !== MAIN_CHAT_GROUP_ID) return;
  if (conversationLoop.getHistory().length > 0) {
    const sessionId = conversationLoop.getSessionId();
    // Default-directory sessions retain null project fields; only explicit selections persist project metadata.
    const isDefaultProject = conversationLoop.getSessionProjectIsDefault();
    if (!isDefaultProject) {
      const project = typeof conversationLoop.getSessionProjectContext === "function"
        ? conversationLoop.getSessionProjectContext()
        : {
            projectRoot: typeof conversationLoop.getSessionProjectRoot === "function" ? conversationLoop.getSessionProjectRoot() ?? undefined : undefined,
            projectName: typeof conversationLoop.getSessionProjectName === "function" ? conversationLoop.getSessionProjectName() ?? undefined : undefined,
          };
      const { projectRoot, projectName } = project;
      if (projectRoot || projectName) {
        // The turn already finished. Failing the send here offers to replay
        // successful tool calls if a sidecar is unreadable.
        try {
          await memoryManager.sessions.updateSessionMetadata(sessionId, (current) => {
            if (current?.sessionKind === "main"
              && (!projectRoot || projectRoot === current.projectRoot)
              && (!projectName || projectName === current.projectName)) return undefined;
            return {
              ...current,
              sessionKind: "main",
              ...(projectRoot ? { projectRoot } : {}),
              ...(projectName ? { projectName } : {}),
            };
          }, { projectRoot });
        } catch {
          log.warn("Could not update the project metadata after a completed turn");
        }
      }
    }
    if (conversationLoop.getSessionId() !== sessionId) return;
    try {
      await memoryManager.sessions.markMainActiveResume(sessionId);
    } catch {
      log.warn("Could not record the active conversation after a completed turn");
    }
    return;
  }
  if (input.trim() === "/new" && isUserKeyboardOrigin(inputOrigin)) {
    await memoryManager.sessions.markMainActiveFresh();
  }
}

export interface ChatSendContext {
  /** The proof the core received with this send, never read from the message body. */
  keyboardIntent?: VerifiedUserKeyboardIntent;
  createStreamEventSink: (streamId: number, sendRequestId?: string) => ConversationStreamEventSink;
  allocateStreamId: () => number;
  trackStreamTurn: (factory: (signal?: AbortSignal) => Promise<ChatSendResult>) => Promise<ChatSendResult>;
  onTurnSettled: (listener: () => void) => () => void;
  /** Host-owned remote-controller authority; external payloads cannot supply it. */
  remoteControllerAuthority?: RemoteControllerAuthority;
  inputAdmission?: InputAdmission;
  queueAdmission?: ConversationInputAdmission;
  /** The host goes on with the goal of the chat; the transcript shows this text. */
  continuesGoal?: { displayText: string };
  /** The owner typed this text in a window of their own computer that shows this one. */
  typedAfar?: boolean;
  /** Host-owned cancellation from admission and, when present, the public-turn owner. */
  abortSignal?: AbortSignal;
}

export type ChatSendResult = TurnResult | { ok: false; error: string };

export async function handleChatSend(
  deps: IpcDeps,
  payload: unknown,
  ctx: ChatSendContext,
): Promise<ChatSendResult> {
  const admission = ctx.inputAdmission;
  let accepted = false;
  const accept = () => {
    if (accepted) return;
    accepted = true;
    ctx.queueAdmission?.enter();
    admission?.settle({ requestId: admission.requestId, status: "accepted" });
  };
  let reason = "send-failed";
  try {
    const result = await dispatchChatSend(deps, payload, ctx, accept);
    if (!accepted) {
      if ("error" in result) reason = result.error;
      else if (result.projectWorkRevoked) reason = "project-scope-changed";
      else if (result.stopReason === "interrupted") reason = "turn-cancelled-before-start";
      if (typeof payload === "object" && payload && "sendRequestId" in payload && typeof payload.sendRequestId === "string" && !("error" in result)) {
        return { ok: false, error: reason };
      }
    }
    return result;
  } finally {
    if (admission && !accepted) admission.settle({ requestId: admission.requestId, status: "refused", reason });
  }
}

async function dispatchChatSend(
  deps: IpcDeps, payload: unknown, ctx: ChatSendContext, accept: () => void,
): Promise<ChatSendResult> {
  const { conversationLoop, personaPromptStore } = deps;
  if (deps.remoteUser !== undefined && ctx.remoteControllerAuthority?.actorId !== deps.remoteUser.actorId) {
    return { ok: false, error: "remote-user-required" };
  }
  if (!isRemoteControllerAuthorityCurrent(ctx.remoteControllerAuthority)) {
    return { ok: false, error: "remote-controller-revoked" };
  }
  if (conversationLoop.holdsDeletedSession?.()) return { ok: false, error: "session-changed" };
  const expectedSessionId = conversationLoop.getSessionId();
  const parsed = parseChatSendPayload(payload);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  if (parsed.payload.expectedSessionId !== undefined && parsed.payload.expectedSessionId !== expectedSessionId) {
    return { ok: false, error: "session-mismatch" };
  }
  const { input, attachments, inputOrigin, userActivation, personaPromptId, pluginPromptId, sendRequestId } = parsed.payload;
  const turnScopedPluginIds = resolvePluginPromptScope(personaPromptStore, pluginPromptId, input);
  const validated = validateUserContentParts(attachments);
  const streamId = ctx.allocateStreamId();
  const sink = ctx.createStreamEventSink(streamId, sendRequestId);
  return ctx.trackStreamTurn(async (admissionSignal) => {
    const completion = deferTurnCompletion(sink);
    completion.publishAfterTurnSettles(ctx.onTurnSettled);
    const abortSignal = admissionSignal && ctx.abortSignal
      ? AbortSignal.any([admissionSignal, ctx.abortSignal]) : admissionSignal ?? ctx.abortSignal;
    let turnEntered = false;
    try {
      abortSignal?.throwIfAborted();
      if (pluginPromptId?.startsWith("local:")) {
        const template = await personaPromptStore?.getLocalTemplate(pluginPromptId, conversationLoop.getSessionProjectRoot?.() ?? undefined);
        if (!template || parseStagedEnvelope(input)?.source !== agentPluginPromptEnvelopeSource(template)) {
          return { ok: false, error: "local-prompt-unavailable" };
        }
      }
      const personaPrompt = await resolvePersonaRolePrompt(personaPromptStore, personaPromptId, conversationLoop.getSessionProjectRoot?.() ?? undefined);
      abortSignal?.throwIfAborted();
      // Recheck remote authority after asynchronous persona resolution; revocation may race it.
      if (!isRemoteControllerAuthorityCurrent(ctx.remoteControllerAuthority)) {
        return { ok: false, error: "remote-controller-revoked" };
      }
      if (conversationLoop.getSessionId() !== expectedSessionId) {
        return { ok: false, error: "session-mismatch" };
      }
      if (!personaPrompt.ok) return { ok: false, error: personaPrompt.error };
      // Automatic queue intake has no live keyboard gesture; audit it separately from keyboard sends.
      if (inputOrigin === "queue-auto") {
        logPermissionEvent("chat_utterance_queued", { sessionId: permissionLogId(conversationLoop.getSessionId(), "session") });
      }
      abortSignal?.throwIfAborted();
      // Check revoked remote authority inside the lease's deferred effect-entry factory.
      if (!isRemoteControllerAuthorityCurrent(ctx.remoteControllerAuthority)) {
        return { ok: false, error: "remote-controller-revoked" };
      }
      // Snapshot the mailbox under the receiving turn's lease so session mutation cannot switch its owner.
      const mailboxTurn = inputOrigin === "user-keyboard" || inputOrigin === "queue-auto"
        ? await prepareParentMailboxTurn(deps)
        : null;
      if (!isRemoteControllerAuthorityCurrent(ctx.remoteControllerAuthority)) {
        return { ok: false, error: "remote-controller-revoked" };
      }
      // Redact only under an accepted lease; refused overlapping sends must not create DLP records or notices.
      const expanded = await expandFileMentionContext(conversationLoop, input, inputOrigin, validated, abortSignal);
      abortSignal?.throwIfAborted();
      if (!isRemoteControllerAuthorityCurrent(ctx.remoteControllerAuthority)) {
        return { ok: false, error: "remote-controller-revoked" };
      }
      if (ctx.queueAdmission && !ctx.queueAdmission.canEnter()) return { ok: false, error: "queue-blocked" };
      const displayText = ctx.queueAdmission?.displayText ?? ctx.continuesGoal?.displayText ?? expanded.displayText;
      // No await may separate the last authority check from the model effect.
      if (!isRemoteControllerAuthorityCurrent(ctx.remoteControllerAuthority)) {
        return { ok: false, error: "remote-controller-revoked" };
      }
      abortSignal?.throwIfAborted();
      turnEntered = true;
      const typedText = ctx.queueAdmission?.typedText ?? (parsed.payload.suggested ? [] : ctx.typedAfar ? [displayText ?? input] : undefined);
      const result = await runStreamedTurn(
        conversationLoop,
        expanded.input,
        completion.sink,
        {
          settingsService: deps.settingsService,
          ...((ctx.inputAdmission || ctx.queueAdmission || sendRequestId) && { onInputAccepted: accept }),
          ...(ctx.queueAdmission ? { hostSubmitted: true as const, queueDelivery: ctx.queueAdmission.delivery } : {}),
          ...(ctx.continuesGoal ? { hostSubmitted: true as const, continuesGoal: true as const } : {}),
          typedAddresses: ctx.queueAdmission?.typedAddresses ?? parsed.payload.typedAddresses ?? [],
          ...(typedText ? { typedText: typedText.map(text => redactOutgoingDisplayText(deps.settingsService, text)) } : {}),
          attachments: validated,
          inputOrigin,
          ...(inputOrigin === "user-keyboard" ? {
            keyboard: { intent: ctx.keyboardIntent, sessionId: expectedSessionId },
          } : {}),
          ...((inputOrigin === "user-keyboard" || inputOrigin === "queue-auto") && !ctx.continuesGoal
            ? { suggestionInput: displayText ?? input, afterCompletion: completion.afterPublish } : {}),
          ...(displayText === undefined ? {} : { displayText }),
          ...((inputOrigin === "user-keyboard" && userActivation === true || ctx.remoteControllerAuthority !== undefined)
            ? { requestAnchorRawIntent: input }
            : {}),
          ...(personaPrompt.rolePrompt ? { rolePrompt: personaPrompt.rolePrompt } : {}),
          ...(turnScopedPluginIds ? { turnScopedPluginIds } : {}),
          ...(mailboxTurn
            ? {
                initialGuidance: mailboxTurn.initialGuidance,
                initialGuidanceDisplayText: mailboxTurn.displayText,
                hostInjectionId: mailboxTurn.hostInjectionId,
                approvalReasonPrefix: mailboxTurn.approvalReasonPrefix,
                reportsOnlyFileReads: mailboxTurn.reportsOnlyFileReads,
                subAgentReport: mailboxTurn.childTitle === undefined
                  ? {}
                  : { title: mailboxTurn.childTitle },
              }
            : {}),
          ...(ctx.remoteControllerAuthority
            ? { remoteControllerAuthority: ctx.remoteControllerAuthority }
            : {}),
          ...(abortSignal === undefined ? {} : { abortSignal }),
        },
      ).catch(async (error: unknown) => {
        // A turn that threw may still have kept the row carrying the reports.
        await acknowledgeParentMailboxAfterTurn(deps, mailboxTurn, null);
        throw error;
      });
      await acknowledgeParentMailboxAfterTurn(deps, mailboxTurn, result);
      await markMainActiveAfterTurn(deps, expanded.input, inputOrigin);
      return result;
    } catch (error) {
      if (error instanceof InputAttestationError) return INPUT_ATTESTATION_REFUSED;
      if (turnEntered || !abortSignal?.aborted) {
        if (ctx.queueAdmission) completion.failHostSubmittedTurn();
        throw error;
      }
      completion.sink({ kind: "turn.completed" });
      return { text: "", toolCalls: [], route: "default", stopReason: "interrupted" };
    }
  });
}

// Omitted families preserves main-store filtering; explicit families request cross-store federation.
function requestedSessionFamilies(raw: unknown): ReadonlySet<SessionFamily> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const families = new Set<SessionFamily>();
  for (const value of raw) {
    if (isSessionFamily(value)) families.add(value);
  }
  return families.size > 0 ? families : undefined;
}

type ChildListing = Pick<SubAgentRunner, "listSubAgentSessions" | "listWorkBoardRunSessions" | "getSessionListEntry">;

// Federate requested conversation families across their owning stores with one shared pagination contract.
export async function handleChatSessions(
  deps: IpcDeps,
  opts?: { limit?: unknown; before?: unknown; beforeId?: unknown; after?: unknown; kind?: unknown; routineId?: unknown; projectRoot?: unknown; families?: unknown; sidebar?: unknown },
): Promise<SessionListResult> {
  const { conversationLoop, memoryManager } = deps;
  const limit = typeof opts?.limit === "number" && Number.isFinite(opts.limit)
    ? Math.max(1, Math.min(SESSION_LIST_MAX_LIMIT, Math.floor(opts.limit)))
    : 20;
  const beforeTime = typeof opts?.before === "string" ? Date.parse(opts.before) : Number.NaN;
  const before = Number.isNaN(beforeTime) ? undefined : new Date(beforeTime);
  const afterTime = typeof opts?.after === "string" ? Date.parse(opts.after) : Number.NaN;
  const after = Number.isNaN(afterTime) ? undefined : new Date(afterTime);
  const beforeId = isValidSessionId(opts?.beforeId)
    ? opts.beforeId
    : undefined;
  const kind = isSessionListKindFilter(opts?.kind) ? opts.kind : "main";
  const families = requestedSessionFamilies(opts?.families);
  const routineId = typeof opts?.routineId === "string" ? opts.routineId : undefined;
  const store = memoryManager.sessions;
  const list = await store.prepareSessionListPage?.(limit) ?? store.listSessionsPage.bind(store);
  if (memoryManager.sessions !== store) throw new Error("Session store changed while listing");
  const requestedProjectRoot = normalizeProjectString(opts?.projectRoot, MAX_PROJECT_ROOT_CHARS);
  const resolvedProject = requestedProjectRoot ? resolveAuthorizedWorkspaceProject(requestedProjectRoot) : undefined;
  const projectRoot = resolvedProject
    ? resolvedProject.authorized && resolvedProject.project
      ? resolvedProject.project.projectRoot
      : "__ave_unauthorized_project_root__"
    : undefined;
  const includeUnscoped = resolvedProject?.authorized === true && resolvedProject.project?.isDefault === true;
  const sessions = withLocalityDecision(() => list({ kind: families ? "all" : kind, ...(routineId ? { routineId } : {}), ...(projectRoot ? { projectRoot } : {}), ...(includeUnscoped ? { includeUnscoped: true } : {}), limit, ...(before ? { before } : {}), ...(beforeId ? { beforeId } : {}), ...(after ? { after } : {}) })
    .flatMap((s): SessionListRow[] => {
      // Strip legacy default-project tags at the read boundary so they cannot become named sidebar projects.
      const isLegacyDefaultTagged = Boolean(s.projectRoot) && isDefaultWorkspaceRoot(s.projectRoot!);
      const row = toSessionListRow(
        "main",
        isLegacyDefaultTagged ? { ...s, projectRoot: undefined, projectName: undefined } : s,
      );
      if (row === null) return [];
      if (families && !families.has(row.family)) return [];
      return [row];
    }));
  if (!families) {
    return { current: conversationLoop.getSessionId(), sessions };
  }
  const pageWindow = { limit, before, beforeId, after, projectRoot, includeUnscoped };
  const sidebar = sessionSidebarQuery(opts?.sidebar);
  const runner = deps.getSubAgentRunner?.();
  const listing = sidebar ? runner?.createSidebarListing() : undefined;
  const children = sidebar ? listing : runner;
  const federated = [
    ...sessions,
    ...(families.has("work-board") ? await workBoardRunRows(deps, children, pageWindow) : []),
    ...(families.has("side-chat") ? sideChatRows(deps, pageWindow) : []),
    ...(families.has("subagent") ? subAgentRows(children, pageWindow) : []),
  ]
    .sort((a, b) => {
      const delta = b.modifiedAt.localeCompare(a.modifiedAt);
      return delta !== 0 ? delta : b.id.localeCompare(a.id);
    })
    .slice(0, limit);
  const pageById = new Map<string, SessionListRow>();
  for (const row of federated) if (!pageById.has(row.id)) pageById.set(row.id, row);
  const expanded: SessionListRow[] = [];
  if (sidebar && families.has("subagent")) {
    for (const id of sidebar.expandedParentIds) {
      const parent = pageById.get(id) ?? await sessionRowById(deps, children, id);
      if (!parent || projectRoot !== undefined && !projectRootEquals(parent.projectRoot, projectRoot) && !(includeUnscoped && parent.projectRoot === undefined)) continue;
      expanded.push(parent, ...subAgentRows(children, { limit: SESSION_LIST_MAX_LIMIT, originSessionId: id, projectRoot: parent.projectRoot, includeUnscoped: false })
        .filter((child) => sameSessionProject(parent, child)));
    }
  }
  // A synchronous page can share its activity snapshot. Any awaited lookup can change live status.
  const readActivity = () => runner?.getSessionActivitySnapshot().sessions ?? [];
  const activity = families.has("subagent") ? readActivity() : undefined;
  let refreshActivity = false;
  const running: SessionListRow[] = [];
  if (activity) {
    for (const state of activity) {
      if (!state.running && !state.attention || pageById.has(state.sessionId)) continue;
      const row = await sessionRowById(deps, children, state.sessionId);
      refreshActivity = true;
      if (row?.family === "subagent" && (projectRoot === undefined || projectRootEquals(row.projectRoot, projectRoot) || includeUnscoped && row.projectRoot === undefined)) running.push(row);
    }
  }
  // A conversation the window keeps (open in a pane, waiting) may be older than the page: read it by id, as an expanded parent is.
  for (const row of expanded) pageById.set(row.id, row);
  for (const id of sidebar?.keptSessionIds ?? []) {
    if (pageById.has(id)) continue;
    const row = await sessionRowById(deps, children, id);
    refreshActivity = true;
    if (row && families.has(row.family) && (projectRoot === undefined || projectRootEquals(row.projectRoot, projectRoot) || includeUnscoped && row.projectRoot === undefined)) expanded.push(row);
  }
  const related = [...running, ...expanded];
  const page = [...federated, ...related];
  if (page.some((row) => row.family === "subagent" && row.originSessionId)) {
    related.push(...await sessionPageParents(deps, children, page));
    refreshActivity = true;
  }
  const projection = sidebar ? sidebarSessionRows(listing, [...federated, ...related],
    activity && !refreshActivity ? activity : readActivity(), sidebar) : undefined;
  return { current: conversationLoop.getSessionId(), sessions: federated, related, ...(projection ? { sidebar: projection } : {}) };
}

const isSurfaceId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 256;

/**
 * The window's kept ids, bounded and deduplicated. The window builds them from ids it already holds, so a list that is not
 * one, or holds an entry that is not an id, is a broken caller and fails. Absence (a caller that keeps nothing) is allowed.
 */
function keptIds(value: unknown, isId: (id: unknown) => id is string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("Invalid sidebar query");
  const ids = value.slice(0, SESSION_LIST_MAX_LIMIT);
  if (!ids.every(isId)) throw new Error("Invalid sidebar query");
  return [...new Set(ids)];
}

/** A surface's creator as the renderer names it: absent, or a session id with an optional direct parent. Anything else is the
 * renderer breaking the query's contract, and the query is refused. */
function surfaceCreator(value: unknown): { creator?: { sessionId: string; directParentSessionId?: string } } {
  if (value === undefined) return {};
  if (!value || typeof value !== "object") throw new Error("Invalid sidebar query: a surface creator is not an object");
  const { sessionId, directParentSessionId } = value as { sessionId?: unknown; directParentSessionId?: unknown };
  if (!isValidSessionId(sessionId)) throw new Error("Invalid sidebar query: a surface creator names no session");
  if (directParentSessionId !== undefined && !isValidSessionId(directParentSessionId)) {
    throw new Error("Invalid sidebar query: a surface creator's parent is not a session");
  }
  return { creator: { sessionId, ...(directParentSessionId === undefined ? {} : { directParentSessionId }) } };
}

/** The conversation whose work panel holds a surface: absent, or a session id. Anything else refuses the query. */
function surfacePanelOwner(value: unknown): { panelOwner?: string } {
  if (value === undefined) return {};
  if (!isValidSessionId(value)) throw new Error("Invalid sidebar query: a surface's panel owner is not a session");
  return { panelOwner: value };
}

function sessionSidebarQuery(value: unknown): SessionSidebarQuery | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") throw new Error("Invalid sidebar query");
  const query = value as Partial<SessionSidebarQuery>;
  if (typeof query.rootLimit !== "number" || !Number.isFinite(query.rootLimit) || !Array.isArray(query.expandedParentIds)) {
    throw new Error("Invalid sidebar query");
  }
  return {
    rootLimit: Math.max(1, Math.min(SESSION_LIST_MAX_LIMIT, Math.floor(query.rootLimit))),
    rootLimits: query.rootLimits,
    expandedParentIds: [...new Set(query.expandedParentIds.slice(0, SESSION_LIST_MAX_LIMIT).filter(isValidSessionId))],
    selectedSessionId: isValidSessionId(query.selectedSessionId) ? query.selectedSessionId : undefined,
    keptSessionIds: keptIds(query.keptSessionIds, isValidSessionId),
    keptSurfaceIds: keptIds(query.keptSurfaceIds, isSurfaceId),
    pinnedSessionIds: Array.isArray(query.pinnedSessionIds) ? query.pinnedSessionIds.slice(0, SESSION_LIST_MAX_LIMIT).filter(isValidSessionId) : [],
    showArchived: query.showArchived === true,
    surfaces: Array.isArray(query.surfaces) ? query.surfaces.slice(0, SESSION_LIST_MAX_LIMIT).flatMap((surface) => {
      if (!surface || typeof surface !== "object"
        || typeof surface.id !== "string" || surface.id.length === 0 || surface.id.length > 256
        || typeof surface.modifiedAt !== "string" || surface.modifiedAt.length > 64
        || !Number.isFinite(Date.parse(surface.modifiedAt))) return [];
      return [{
        id: surface.id,
        projectRoot: normalizeProjectString(surface.projectRoot, MAX_PROJECT_ROOT_CHARS),
        modifiedAt: new Date(surface.modifiedAt).toISOString(),
        boundSessionIds: Array.isArray(surface.boundSessionIds)
          ? surface.boundSessionIds.slice(0, SESSION_LIST_MAX_LIMIT).filter(isValidSessionId)
          : [],
        ...surfaceCreator(surface.creator),
        ...surfacePanelOwner(surface.panelOwner),
      }];
    }) : [],
    defaultProjectRoot: normalizeProjectString(query.defaultProjectRoot, MAX_PROJECT_ROOT_CHARS),
    projectRoots: Array.isArray(query.projectRoots) ? query.projectRoots.slice(0, SESSION_LIST_MAX_LIMIT).flatMap((root) => {
      const normalized = normalizeProjectString(root, MAX_PROJECT_ROOT_CHARS);
      return normalized ? [normalized] : [];
    }) : undefined,
  };
}

function sameSessionProject(left: Pick<SessionListRow, "projectRoot">, right: Pick<SessionListRow, "projectRoot">): boolean {
  return left.projectRoot === undefined && right.projectRoot === undefined || projectRootEquals(left.projectRoot, right.projectRoot);
}

/** Choose visible branches once, together with the live state that keeps them reachable. */
function sidebarSessionRows(
  listing: ReturnType<SubAgentRunner["createSidebarListing"]> | undefined,
  rows: SessionListRow[],
  activity: readonly { sessionId: string; running: boolean; attention: boolean }[],
  query: SessionSidebarQuery,
): NonNullable<SessionListResult["sidebar"]> {
  const paneSurfaces = new Map<string, string>();
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const surface of query.surfaces ?? []) {
    for (const id of surface.boundSessionIds ?? []) {
      const row = byId.get(id);
      if (row?.family === "side-chat" && row.paneTabId === surface.id) paneSurfaces.set(id, surface.id);
    }
  }
  let hasArchived = false;
  for (const row of byId.values()) {
    if (row.archivedAt !== undefined) hasArchived = true;
    if (row.family === "side-chat" && row.paneTabId && !row.archivedAt && !paneSurfaces.has(row.id)) byId.delete(row.id);
  }
  rows = [...byId.values()];
  const parentOf = new Map<string, string>();
  for (const row of rows) {
    const parent = row.family === "subagent" && row.originSessionId ? byId.get(row.originSessionId) : undefined;
    if (parent && sameSessionProject(row, parent)) parentOf.set(row.id, parent.id);
  }
  for (const id of parentOf.keys()) {
    const seen = new Set([id]);
    let next = parentOf.get(id);
    while (next !== undefined) {
      if (seen.has(next)) { parentOf.delete(next); break; }
      seen.add(next);
      next = parentOf.get(next);
    }
  }
  const rootOf = (id: string): string => {
    let root = id;
    for (let parent = parentOf.get(root); parent !== undefined; parent = parentOf.get(root)) {
      root = parent;
    }
    return root;
  };
  // The list a row is paged in: its project among the open ones, else the default project's.
  // Page counts use the first spelling supplied by the sidebar, even for equivalent Windows paths.
  const projects = new Map<string, string>();
  for (const root of query.projectRoots ?? []) {
    const key = projectRootKey(root);
    if (key && !projects.has(key)) projects.set(key, root);
  }
  const projectKey = (projectRoot: string | undefined): string => query.projectRoots
    ? projects.get(projectRootKey(projectRoot) ?? "") ?? query.defaultProjectRoot ?? ""
    : projectRoot ?? query.defaultProjectRoot ?? "";
  // A page or terminal a conversation created is listed under it (owner decision 2026-12-11): under the creator, else the
  // creator's parent, else the conversation whose panel holds it, when listed in the same project; never under a chain that runs back through its own pane chat.
  // An archived conversation is listed only when shown, or as context for a conversation the list keeps (running, waiting,
  // selected or kept, with their parents). Otherwise a surface it created stays a root and stays reachable. Listed, it holds
  // its surfaces as any conversation does, as the renderer's tree nests them under it.
  const archivedBranch = (id: string): boolean => {
    for (let current: string | undefined = id; current !== undefined; current = parentOf.get(current)) {
      if (byId.get(current)?.archivedAt) return true;
    }
    return false;
  };
  const keptAsContext = new Set<string>();
  for (const state of activity) if (state.running || state.attention) keptAsContext.add(state.sessionId);
  if (query.selectedSessionId) keptAsContext.add(query.selectedSessionId);
  for (const id of query.keptSessionIds ?? []) keptAsContext.add(id);
  for (const id of [...keptAsContext]) {
    for (let parent = parentOf.get(id); parent !== undefined && !keptAsContext.has(parent); parent = parentOf.get(parent)) keptAsContext.add(parent);
  }
  const listable = (id: string): boolean => query.showArchived || keptAsContext.has(id) || !archivedBranch(id);
  const surfaceParent = new Map<string, string>();
  for (const surface of query.surfaces ?? []) {
    const creator = surface.creator;
    // Then the conversation whose work panel holds it (the panel belongs to the conversation, owner decision 2026-12-11).
    const parent = [creator?.sessionId, creator?.directParentSessionId, surface.panelOwner]
      .find((id) => id !== undefined && byId.has(id) && listable(id));
    if (parent !== undefined && projectKey(byId.get(parent)?.projectRoot) === projectKey(surface.projectRoot)) {
      surfaceParent.set(surface.id, parent);
    }
  }
  const reachesSurface = (sessionId: string, target: string): boolean => {
    const seen = new Set<string>();
    for (let current: string | undefined = sessionId; current !== undefined && !seen.has(current);) {
      seen.add(current);
      const pane = paneSurfaces.get(current);
      if (pane === undefined) { current = parentOf.get(current); continue; }
      if (pane === target || seen.has(`surface:${pane}`)) return pane === target;
      seen.add(`surface:${pane}`);
      current = surfaceParent.get(pane);
    }
    return false;
  };
  for (const [id, parent] of [...surfaceParent]) {
    if (reachesSurface(parent, id)) surfaceParent.delete(id);
  }
  const active = new Map(activity.map((state) => [state.sessionId, state]));
  const retained = new Set(activity.filter((state) => state.running || state.attention).map((state) => state.sessionId));
  if (query.selectedSessionId) retained.add(query.selectedSessionId);
  for (const id of query.keptSessionIds ?? []) retained.add(id);
  // A kept surface listed under a conversation keeps that conversation, and a kept conversation's pane surface is kept.
  const keptSurfaces = new Set(query.keptSurfaceIds ?? []);
  for (let grew = true; grew;) {
    grew = false;
    for (const id of retained) {
      const parent = parentOf.get(id);
      if (parent && !retained.has(parent)) { retained.add(parent); grew = true; }
      const pane = paneSurfaces.get(rootOf(id));
      if (pane !== undefined && !keptSurfaces.has(pane)) { keptSurfaces.add(pane); grew = true; }
    }
    for (const id of keptSurfaces) {
      const parent = surfaceParent.get(id);
      if (parent !== undefined && !retained.has(parent)) { retained.add(parent); grew = true; }
    }
  }
  const retainedRoots = new Set([...retained].map(rootOf));
  const isArchiveVisible = (id: string): boolean => {
    if (query.showArchived || retained.has(id)) return true;
    for (let current: string | undefined = id; current !== undefined; current = parentOf.get(current)) {
      if (byId.get(current)?.archivedAt) return false;
    }
    return true;
  };
  const retainedSurfaces = keptSurfaces;
  const pinned = new Set(query.pinnedSessionIds);
  const roots = [
    ...rows.filter((row) => !parentOf.has(row.id) && !paneSurfaces.has(row.id) && isArchiveVisible(row.id))
      .map((row) => ({ ...row, surface: false, pinned: pinned.has(row.id) })),
    ...(query.surfaces ?? []).filter((surface) => !surfaceParent.has(surface.id)).map((surface) => ({ ...surface, surface: true, pinned: false })),
  ].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.modifiedAt.localeCompare(a.modifiedAt) || Number(a.surface) - Number(b.surface) || b.id.localeCompare(a.id));
  const visible = new Set<string>();
  const visibleSurfaceIds: string[] = [];
  const counts = new Map<string, number>();
  const hiddenRoots: Record<string, number> = Object.create(null);
  for (const root of roots) {
    const key = projectKey(root.projectRoot);
    // Pinned conversations have their own section above the recent ones, so they are always shown and take no place in the page.
    if (root.pinned) {
      visible.add(root.id);
      continue;
    }
    const count = counts.get(key) ?? 0;
    counts.set(key, count + 1);
    const requested = query.rootLimits && Object.hasOwn(query.rootLimits, key) ? query.rootLimits[key] : query.rootLimit;
    const limit = typeof requested === "number" && Number.isFinite(requested) ? Math.max(1, Math.min(SESSION_LIST_MAX_LIMIT, Math.floor(requested))) : query.rootLimit;
    if (count < limit || (root.surface ? retainedSurfaces.has(root.id) : retainedRoots.has(root.id))) {
      if (root.surface) visibleSurfaceIds.push(root.id);
      else visible.add(root.id);
    }
    else hiddenRoots[key] = (hiddenRoots[key] ?? 0) + 1;
  }
  // A listed surface is shown with the conversation it sits under, and a pane chat with its surface: settle both together.
  const sessionShown = (id: string) => visible.has(rootOf(id)) || visibleSurfaceIds.includes(paneSurfaces.get(rootOf(id)) ?? "");
  for (let grew = true; grew;) {
    grew = false;
    for (const [id, parent] of surfaceParent) {
      if (visibleSurfaceIds.includes(id) || !isArchiveVisible(parent) || !sessionShown(parent)) continue;
      visibleSurfaceIds.push(id);
      grew = true;
    }
  }
  const parents = listing?.listSubAgentSessionParents() ?? [];
  return {
    rows: rows.filter((row) => isArchiveVisible(row.id) && sessionShown(row.id)).map((row) => ({
      ...row,
      context: !query.showArchived && Boolean(row.archivedAt),
      running: active.get(row.id)?.running ?? false,
      attention: active.get(row.id)?.attention ?? false,
      hasChildren: parents.some((child) => child.originSessionId === row.id && sameSessionProject(child, row)),
    })),
    hiddenRoots,
    hasArchived,
    visibleSurfaceIds,
  };
}

const SESSION_ANCESTOR_MAX_DEPTH = 64;

/** Supplemental rows never change the primary page's last-row cursor. */
async function sessionPageParents(deps: IpcDeps, children: ChildListing | undefined, page: readonly SessionListRow[]): Promise<SessionListRow[]> {
  const present = new Set(page.map((row) => row.id));
  const lookedUp = new Map<string, SessionListRow | null>(page.map((row) => [row.id, row]));
  const parents: SessionListRow[] = [];
  for (const child of page) {
    const seen = new Set([child.id]);
    let current = child;
    let depth = 0;
    while (current.family === "subagent" && current.originSessionId) {
      const id = current.originSessionId;
      if (seen.has(id)) break;
      if (depth === SESSION_ANCESTOR_MAX_DEPTH) {
        log.error({ sessionId: child.id, ancestorId: id, maxDepth: SESSION_ANCESTOR_MAX_DEPTH },
          "session-ancestor-depth-exceeded: session ancestry exceeds the depth contract");
        break;
      }
      seen.add(id);
      if (!lookedUp.has(id)) lookedUp.set(id, await sessionRowById(deps, children, id));
      const parent = lookedUp.get(id);
      if (!parent || !(parent.projectRoot === undefined && current.projectRoot === undefined || projectRootEquals(parent.projectRoot, current.projectRoot))) break;
      if (!present.has(id)) {
        parents.push(parent);
        present.add(id);
      }
      current = parent;
      depth += 1;
    }
  }
  return parents;
}

async function sessionRowById(deps: IpcDeps, children: ChildListing | undefined, id: string): Promise<SessionListRow | null> {
  const main = deps.memoryManager.sessions.getSessionListEntry(id);
  if (main) {
    const legacyDefault = main.projectRoot !== undefined && isDefaultWorkspaceRoot(main.projectRoot);
    const row = toSessionListRow("main", legacyDefault ? { ...main, projectRoot: undefined, projectName: undefined } : main);
    if (row) return row;
  }
  const side = deps.sideChatMemoryManager?.sessions.getSessionListEntry(id);
  if (side) return toSessionListRow("side-chat", side);
  const child = children?.getSessionListEntry(id);
  if (!child) return null;
  if (child.workBoardItemId !== undefined) {
    const rows = await workBoardRunRows(deps, children, { limit: 1, includeUnscoped: false }, [child]);
    return rows.at(0) ?? null;
  }
  const row = toSessionListRow("subagent", child);
  return row;
}

function subAgentRows(
  runner: ChildListing | undefined,
  window: { limit: number; before?: Date; beforeId?: string; after?: Date; projectRoot?: string; includeUnscoped: boolean; originSessionId?: string },
): SessionListRow[] {
  if (!runner) return [];
  return runner.listSubAgentSessions(window).flatMap((session) => {
    const row = toSessionListRow("subagent", session);
    return row?.family === "subagent" ? [row] : [];
  });
}

async function workBoardRunRows(
  deps: IpcDeps,
  runner: ChildListing | undefined,
  window: {
    limit: number;
    before?: Date;
    beforeId?: string;
    after?: Date;
    projectRoot?: string;
    includeUnscoped: boolean;
  },
  listedRuns?: readonly SessionListEntry[],
): Promise<SessionListRow[]> {
  const store = deps.workBoardStore;
  if (!runner || !store) return [];
  const runs = listedRuns ?? runner.listWorkBoardRunSessions({
    limit: window.limit,
    ...(window.before ? { before: window.before } : {}),
    ...(window.beforeId ? { beforeId: window.beforeId } : {}),
    ...(window.after ? { after: window.after } : {}),
  });
  const seen = new Set<number>();
  const rows: SessionListRow[] = [];
  for (const run of runs) {
    const itemId = run.workBoardItemId;
    if (itemId === undefined || seen.has(itemId)) continue;
    seen.add(itemId);
    const family = sessionFamilyOf("subagent", run);
    if (family === null) continue;
    const found = await store.get(itemId);
    if (found.status !== "found") continue;
    const item = found.item;
    if (
      window.projectRoot !== undefined &&
      !projectRootEquals(item.projectRoot, window.projectRoot) &&
      !(window.includeUnscoped && item.projectRoot === undefined)
    ) continue;
    rows.push({
      id: run.id,
      modifiedAt: run.modifiedAt.toISOString(),
      title: item.title,
      ...(run.preview ? { preview: run.preview.slice(0, 200) } : {}),
      sessionKind: run.sessionKind,
      family,
      workBoardItemId: itemId,
      ...(item.projectRoot ? { projectRoot: item.projectRoot } : {}),
      ...(item.projectName ? { projectName: item.projectName } : {}),
    });
  }
  return rows;
}

// Read side chats from their own store and use host-written originSessionId for parent grouping.
function sideChatRows(
  deps: IpcDeps,
  window: { limit: number; before?: Date; beforeId?: string; after?: Date },
): SessionListRow[] {
  const manager = deps.sideChatMemoryManager;
  if (!manager) return [];
  return manager.sessions
    .listSessionsPage({
      kind: "all",
      limit: window.limit,
      ...(window.before ? { before: window.before } : {}),
      ...(window.beforeId ? { beforeId: window.beforeId } : {}),
      ...(window.after ? { after: window.after } : {}),
    })
    .flatMap((s): SessionListRow[] => {
      const row = toSessionListRow("side-chat", s);
      return row === null ? [] : [row];
    });
}

// Read child sessions through the runner's namespace; the main session directory holds none.
function restoredSubAgentRows(deps: IpcDeps, originSessionId: string): RestoredSubAgentRow[] {
  const runner = deps.getSubAgentRunner?.() as
    | { listPersistedSpawnsForOrigin?: (id: string) => Array<Omit<RestoredSubAgentRow, "modifiedAt"> & { modifiedAt: Date }> }
    | undefined;
  if (typeof runner?.listPersistedSpawnsForOrigin !== "function") return [];
  return runner
    .listPersistedSpawnsForOrigin(originSessionId)
    .map((entry) => ({ ...entry, modifiedAt: entry.modifiedAt.toISOString() }));
}

function displayPage(page: ReturnType<IpcDeps["memoryManager"]["sessions"]["loadHistoryPage"]>, before?: string) {
  if (page) return { historyPage: { before, start: page.start, end: page.end, bytes: page.bytes } };
  return before ? { historyPage: { before } } : {};
}

export function handleChatGetHistory(deps: IpcDeps, runtime = deps.conversationSurfaceRuntime): LiveChatHistory {
  const { conversationLoop, memoryManager } = deps;
  const page = memoryManager.sessions.loadHistoryPage?.(conversationLoop.getSessionId());
  const messages = (page?.messages ?? conversationLoop.getHistory().getMessages()) as GenericMessage[];
  const before = page ? page.before : memoryManager.sessions.archivedHistoryBefore?.(conversationLoop.getSessionId(), messages[0]);
  const currentListEntry = memoryManager.sessions.getSessionListEntry(conversationLoop.getSessionId());
  return {
    sessionId: conversationLoop.getSessionId(),
    ...(runtime?.replay ? { replay: runtime.replay } : {}),
    sessionTitle: currentListEntry?.title,
    sessionKind: conversationLoop.getSessionKind(),
    ...(conversationLoop.getSessionRoutineId() ? { routineId: conversationLoop.getSessionRoutineId() } : {}),
    ...(conversationLoop.getSessionRoutineTitle() ? { routineTitle: conversationLoop.getSessionRoutineTitle() } : {}),
    ...(conversationLoop.getSessionProjectRoot() ? { projectRoot: conversationLoop.getSessionProjectRoot() } : {}),
    ...(conversationLoop.getSessionProjectName() ? { projectName: conversationLoop.getSessionProjectName() } : {}),
    // Live bindings include the default workspace even when persisted explicit-project metadata is absent.
    ...(conversationLoop.getSessionProjectIsDefault() ? { projectIsDefault: true } : {}),
    // Startup history must restore sub-agent rows because the prior process's live events are gone.
    restoredSubAgents: restoredSubAgentRows(deps, conversationLoop.getSessionId()),
    ...displayPage(page, before),
    messages: messages.map((message, index) => serializeHistoryMessage(message, (page?.start ?? 0) + index)),
  };
}

// Session-history previews may read non-active sessions without switching them; missing sessions return the stable empty shape.
export function handleChatSessionHistory(deps: IpcDeps, sessionId: string, before?: string): SavedChatHistory {
  const { memoryManager } = deps;
  if (!isValidSessionId(sessionId)) {
    return { ok: false, messages: [] };
  }
  // Catch session I/O and parse failures so corrupted files do not reject renderer IPC.
  let loaded: unknown;
  let page: ReturnType<typeof memoryManager.sessions.loadHistoryPage>;
  try {
    page = memoryManager.sessions.loadHistoryPage?.(sessionId, before);
    if (!page && before !== undefined) return { ok: false, messages: [] };
    loaded = page?.messages ?? memoryManager.sessions.loadSession(sessionId);
  } catch {
    return { ok: false, messages: [] };
  }
  if (!Array.isArray(loaded)) return { ok: false, messages: [] };
  const raw = loaded.filter(
    (m): m is GenericMessage =>
      m != null && typeof m === "object" && "role" in m && "content" in m,
  );
  const messages = raw.map((message, index) => serializeHistoryMessage(message, (page?.start ?? 0) + index));
  // Cursor reads extend an open view. Only opening the session needs its header
  // and a directory scan to recover child sessions.
  if (before !== undefined && page) return { ok: true, messages, ...displayPage(page, page.before) };
  // Return resume-preamble length only; its system-prompt text must not enter chat history.
  let preambleChars = 0;
  let sessionKind: SessionKind = "main";
  let sessionTitle: string | undefined;
  let routineId: string | undefined;
  let routineTitle: string | undefined;
  let routineFiredAt: string | undefined;
  let projectRoot: string | undefined;
  let projectName: string | undefined;
  try {
    const meta = metadataIfReadable(memoryManager.sessions.readSessionMetadataStrict(sessionId));
    if (meta) {
      sessionKind = meta.sessionKind ?? "main";
      sessionTitle = meta.title;
      routineId = meta.routineId;
      routineTitle = meta.routineTitle;
      routineFiredAt = meta.routineFiredAt;
      projectRoot = meta.projectRoot;
      projectName = meta.projectName;
      preambleChars = typeof meta.summaryPreamble === "string" ? meta.summaryPreamble.length : 0;
    }
  } catch {
  }
  if (!sessionTitle) {
    sessionTitle = memoryManager.sessions.getSessionListEntry(sessionId)?.title;
  }
  const earlier = page ? page.before : memoryManager.sessions.archivedHistoryBefore?.(sessionId, raw[0]);
  return {
    ok: true,
    sessionKind,
    ...(sessionTitle ? { sessionTitle } : {}),
    ...(routineId ? { routineId } : {}),
    ...(routineTitle ? { routineTitle } : {}),
    ...(routineFiredAt ? { routineFiredAt } : {}),
    ...(projectRoot ? { projectRoot } : {}),
    ...(projectName ? { projectName } : {}),
    // Rebuild child rows from disk during history load; live spawn events do not survive restart.
    restoredSubAgents: restoredSubAgentRows(deps, sessionId),
    ...displayPage(page, earlier),
    messages,
    preambleChars,
  };
}

/** The row fields a conversation edit may set: title, archive state and unread mark, never other session metadata. */
export interface ConversationRowFields {
  title?: string;
  archivedAt?: string | null;
  unreadSince?: string | null;
}

/**
 * Validate a conversation row edit and turn it into stored fields. Shared by the sidebar's `sessionUpdate` channel and the
 * app-control commands, so a rename from outside is held to the same title rules as one typed in the sidebar.
 */
export function conversationRowFields(
  sessionId: string,
  raw: { title?: unknown; archived?: unknown; unread?: unknown },
  now: string,
): { ok: true; fields: ConversationRowFields } | { ok: false; error: string } {
  const fields: ConversationRowFields = {};
  if (raw.title !== undefined) {
    if (typeof raw.title !== "string") return { ok: false, error: "invalid-title" };
    // Controls and line/paragraph separators become spaces so a title stays one line.
    const title = Array.from(raw.title, (char) => {
      const code = char.codePointAt(0) ?? 0;
      return code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029 ? " " : char;
    }).join("").trim();
    // Reject empty titles; otherwise derived-title fallback silently discards the rename.
    if (!title) return { ok: false, error: "empty-title" };
    fields.title = title;
  }
  if (raw.archived !== undefined) {
    if (typeof raw.archived !== "boolean") return { ok: false, error: "invalid-archived" };
    // Keep Suggestions unarchived while staged cards address it.
    if (raw.archived && isSuggestionsSession(sessionId)) return { ok: false, error: "suggestions-not-archivable" };
    fields.archivedAt = raw.archived ? now : null;
  }
  if (raw.unread !== undefined) {
    if (typeof raw.unread !== "boolean") return { ok: false, error: "invalid-unread" };
    fields.unreadSince = raw.unread ? now : null;
  }
  if (Object.keys(fields).length === 0) return { ok: false, error: "no-fields" };
  return { ok: true, fields };
}
