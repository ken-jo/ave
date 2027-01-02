import { unreadSettingsPath } from "../../data/settings-read-state.js";
import type { ConversationModelReadResult, ConversationModelRequest, ConversationModelSetResult } from "../../shared/conversation-model.js";
import { parseTypedAddresses } from "../../shared/typed-own-address.js";
import { conversationModelView, isSubAgentChoice, routeOfChoice } from "../handlers/conversation-model.js";
import { captureKeyboardSurface, surfaceForContents } from "../../main/approval-surfaces.js";
import { getAgentsRefreshStatus } from "../../main/seed-ave-home-docs.js";
import { SHA256_HEX } from "../../lib/hex-digest-equal.js";
import { ChatGroupAddressError, type ChatGroupPlace, type ChatGroupRecord } from "../../boot/chat-group-lifecycle.js";
import { registerConversationDeleteCore } from "../../main/conversation-delete-core.js";
import { llmSettingsForRoute } from "../../engine/conversation-route.js";
import { BrokerOwnedSessionCleanupError } from "../../engine/conversation-loop.js";
import { redactTerminalText } from "../../observation/terminal-adapter.js";
import { shellTaskOutputTarget } from "../../shared/shell-tasks.js";
import { runRoutinePanelRequest } from "../../shared/routine-panel-request.js";
import { routineFailureWithHostDenial, routineTurnFailure } from "../../routines/routine-turn-outcome.js";
import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";
import { showNativeMessage, pickNativeFiles, pickNativeSavePath } from "../../main/desktop-approval-presentation.js";
import { isAttendedSkillMemoryOwner, registerSkillMemoryHandlers } from "./skill-memory.js";
import { securitySettingsGestures } from "../security-settings-gesture.js";
import { runWithSkillMemoryOwnerInput } from "../../memory/skill-memory-service.js";
import { createCoreChannels, createCoreCommands } from "../core-command.js";
import { registerMemoryMapHandlers } from './memory-map.js';
import { registerWindowsMemoryMapHandlers } from './memory-map-win32.js';
import type { MemoryRetrievalEmbedder } from './memory-retrieval-embeddings.js';
import { createCoreSessionSearchReader, createSessionsSearchHandler } from "./sessions-search.js";
import { createWindowsSessionSearchReader } from "./sessions-search-win32.js";
import { RetiredMemoryConflictError } from "../../memory/memory-manager.js";
import { decideTurnChange, getTurnChangeReview, restoreCodeCheckpoint } from "../../memory/code-checkpoints.js";
import { parseTurnReviewDecision, type TurnReviewError, type TurnReviewResult } from "../../shared/turn-change-review.js";
import { controlShellTask, endShellSession, listAllShellTasks, listShellTasks, ShellSessionCleanupError, stopAllShellTasks } from "../../tools/shell-tools.js";
import { wakeLocalJudge } from "../../engine/orchestrator.js";
import { isRewindMode, type RewindMode } from "../../shared/code-rewind.js";
import { queueRowOnly } from "../../shared/conversation-input-command.js";
import { formatQueueDisplay, formatQueueInject, queueAppSource } from "../../shared/conversation-input-grouping.js";
import { ConversationInputBinding, createConversationInputSteerer, observeQueueReadiness } from "../handlers/conversation-input.js";
import {
  BRANCH_CONTINUATION_REFUSED, bindRemoteControllerToSession, captureKeyboardGesture, hasUserKeyboardIntent, INPUT_ATTESTATION_REFUSED, InputAttestationError, refuseFailedAttestation, USER_GESTURE, RETRY_STEERING_NOT_RESENT, USER_KEYBOARD_REQUIRED,
  isRemoteConnection,
  isRemoteControllerAuthorityCurrent,
  type UserKeyboardIntent,
} from "../../shared/chat-origin.js";
import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { t } from "../../i18n/index.js";
import type { ActiveRolePrompt } from "../../data/role-presets.js";
import type { GenericMessage } from "../../engine/llm/types.js";
import { isTurnStartMessage, isUserTurnMessage, userContentText } from "../../engine/llm/types.js";
import { isPiiRedactionEnabled, maskSensitiveData } from "../../shared/dlp.js";
import { transcriptMarkdownLines } from "../../shared/chat-history.js";
import { countResourceAttachmentFences } from "../../shared/mcp-resource-bounds.js";
import { normalizeToolPairInvariant } from "../../engine/conversation-history.js";
import {
  MAX_LOCAL_USER_CONTENT_PARTS,
  MAX_LOCAL_USER_CONTENT_TEXT_CHARS,
  MAX_LOCAL_USER_CONTENT_TEXT_PARTS,
  normalizeLocalUserContentParts,
} from "../../main/subscription-attachment-input.js";
import { formatAppMessageEnvelope, isAppMessageOrigin } from "../../shared/mcp-app-message-source.js";
import { parseStagedEnvelope } from "../../shared/staged-origins.js";
import { validateHostRendererSender, UNAUTHORIZED_FRAME, auditUnauthorized, admitHostRendererSender } from "../gated.js";
import { isValidSessionId } from "../../shared/session-id.js";
import type { ChatSessionBulkDeleteResult, ChatSessionDeleteResult, SessionListQuery } from "../../shared/session-lookup.js";
import { createLiveTurnFrames } from "../live-turn-frames.js";
import { createChatDeltaSender } from "../chat-delta-sender.js";
import type { ChatGroupMoved, ChatNewOptions, ChatNewReply, LiveChatHistory, LiveChatHistoryReply, SavedChatHistory } from "../../shared/chat-history-types.js";
import { MAX_SESSION_FILE_BYTES } from "../../memory/session-repository.js";
import { undoIdleWork } from "../../memory/idle-work-log.js";
import { sessionMemoryProject } from "../../memory/memory-consolidation-service.js";
import { desktopCalls, wireObject } from "../../boot/desktop-loopback.js";
import { sendWithAttachments, takeAttachments } from "../turn-attachments.js";
import { loopbackRequest } from "../../core-protocol/loopback-method.js";
import {
  keyboardTextOf, keyboardTextOfCommand, receiveUserKeyboardIntent, sendWithKeyboardProof, type VerifiedUserKeyboardIntent,
} from "../../shared/keyboard-intent.js";
import { ASK_USER_QUESTION_PENDING_CHANNEL, ASK_USER_QUESTION_RESPOND_CHANNEL, CHANNELS } from "../../contract/app-contract.js";
import type { IpcDeps } from "../types.js";
import { registerTranscriptHandlers } from "./transcript.js";
import { sendToWebContents } from "../safe-send.js";
import { type SurfaceRef, updateApprovalSurface } from "../../permissions/approval-surface-registry.js";
import {
  getMainWindows,
  remoteEnvironmentOf,
  getPrimaryMainWindow,
  isSecondaryMainWindowContents,
  mainWindowForContents,
  setRoutineChatWaker,
  setConversationsIn,
  setSessionContentsLookup,
} from "../../main/app-state.js";
import { createPlatformConversationEventSink, createPlatformTurnId } from "../../engine/conversation-platform-protocol.js";
import type { JsonObject } from "../../core-protocol/json.js";
import type { CoreTurnLoop, CoreTurnAttachments, CoreTurnRequest } from "../../core-protocol/messages.js";
import { desktopTurnQueue, desktopTurnStream } from "../../boot/desktop-turn-stream.js";
import {
  createConversationCommandPort,
  DESKTOP_CONVERSATION_ACTOR,
} from "../../main/conversation-command-port.js";
import { remoteControllerAuthorityFor } from "../../main/remote-controller-authority.js";
import { createLogger } from "../../lib/logger.js";
import { readDiffSidecar, isSafeId } from "../../tools/write-diff-cache.js";
import type { WriteDiffRecord } from "../../shared/line-diff.js";
import { isToolResultStubContent } from "../../shared/tool-result-stub.js";
import {
  getLlmVendorSettings,
  getLlmThinkingBudgetLimit,
  normalizeLlmThinkingBudgetTokens,
} from "../../shared/llm-vendor-defaults.js";
import {
  deferTurnCompletion,
  runStreamedTurn,
  type ConversationStreamEventSink,
} from "../handlers/chat-stream.js";
import {
  handleChatSend, type ChatSendContext, type ChatSendResult,
  handleChatSessions,
  handleChatGetHistory,
  handleChatSessionHistory,
  personaPromptIdFromUserMessage,
  resolvePersonaRolePrompt,
  redactOutgoingDisplayText,
  sanitizeOutgoingInput,
  markMainActiveAfterTurn,
  prepareParentMailboxTurn,
  acknowledgeParentMailboxAfterTurn,
  resolveChatNewProjectPayload,
  parseChatSendPayload,
  conversationRowFields,
} from "../handlers/chat.js";
import {
  defaultWorkspaceProject,
  resolveAuthorizedWorkspaceProject,
} from "../../main/project-root-authorization.js";
import { createDlpSafeUuid } from "../../shared/dlp-safe-id.js";
import { createConversationSurfaceRuntime } from "../../engine/conversation-surface-runtime.js";
import { createSessionGoalRevival } from "../../main/session-goal-revival.js";
import { stopTurnAndGoal } from "../../main/session-goal-store.js";
import { ensureSuggestionsSession } from "../../main/suggestions-session.js";
import { isSuggestionsSession } from "../../shared/suggestions-session.js";
import type { ConversationSurfaceRuntime } from "../../engine/conversation-surface-runtime.js";
import type { ConversationCommandPort } from "../../main/conversation-command-port.js";
import { MAIN_CHAT_GROUP_ID } from "../../contract/app-contract.js";
import type { ConversationLoop, RunTurnOptions } from "../../engine/conversation-loop.js";
import { hasOnlyKeys, isRecord } from "../../shared/is-record.js";
import { broadcastToAppWindows } from "../window-fanout.js";
import { errorMessage } from "../../shared/error-message.js";
import { activeModelCatalog } from "../../shared/model-catalog/active.js";
import type { ModelCatalogIpcResult } from "../../shared/model-catalog/types.js";
import { readModelCatalogRefreshPolicy } from "../../core/model-catalog/refresh-policy.js";
import { getAdminPolicyPath } from "../../permissions/policy-store.js";
import { parseFileMentionReferences } from "../../shared/file-mention-reference.js";
import { expandFileMentionContext } from "../handlers/file-mention-context.js";
import { SessionMetadataUnreadableError, knownMetadata, metadataIfReadable, openForPerson, unreadableCode } from "../../memory/session-metadata-read.js";

const SESSION_OPEN_IN_OTHER_GROUP = "session-open-in-other-group";
const log = createLogger("chat");
const MAX_MEMORY_PROJECT_ROOT_CHARS = 2_048;
const MAX_MEMORY_PROJECT_NAME_CHARS = 120;
const PROJECT_NOT_ALLOWED = { ok: false, error: "project-not-allowed" } as const;
/** How long a conversation waits for its tile after its window began to load again. */
const TILE_RETURNS_MS = 30_000;

// Imports accept the export envelope and always create a new session, never overwrite an existing one.
const MAX_IMPORTED_MESSAGES = 100_000;

const USER_CONTENT_PART_KEYS: Record<string, readonly string[]> = {
  text: ["type", "text"],
  image: ["type", "image", "mimeType", "width", "height", "bytes"],
  file: ["type", "data", "mimeType"],
};

const UNREADABLE_FIELD = Symbol("unreadable-field");

function ownField(obj: Record<string, unknown>, key: string): unknown {
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return UNREADABLE_FIELD;
  }
}

function isOptionalNonNegativeSafeInteger(value: unknown): boolean {
  return value === undefined
    || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

function isValidUserContentPart(part: unknown): boolean {
  if (!part || typeof part !== "object" || Array.isArray(part)) return false;
  const p = part as Record<string, unknown>;
  const type = ownField(p, "type");
  if (typeof type !== "string" || !Object.hasOwn(USER_CONTENT_PART_KEYS, type)) return false;
  if (!hasOnlyKeys(p, USER_CONTENT_PART_KEYS[type])) return false;

  if (type === "text") return typeof ownField(p, "text") === "string";

  if (type === "image") {
    const image = ownField(p, "image");
    const mimeType = ownField(p, "mimeType");
    const width = ownField(p, "width");
    const height = ownField(p, "height");
    const bytes = ownField(p, "bytes");
    return typeof image === "string"
      && (mimeType === undefined || typeof mimeType === "string")
      && isOptionalNonNegativeSafeInteger(width)
      && isOptionalNonNegativeSafeInteger(height)
      && isOptionalNonNegativeSafeInteger(bytes);
  }

  if (type === "file") {
    return typeof ownField(p, "data") === "string" && typeof ownField(p, "mimeType") === "string";
  }
  return false;
}

// Read owned array indices; sparse, unreadable, or overridden iteration must fail closed.
function hasValidUserContentPartComposition(raw: unknown): boolean {
  if (!Array.isArray(raw)) return false;

  let length: number;
  try {
    length = raw.length;
  } catch {
    return false;
  }
  if (
    !Number.isSafeInteger(length)
    || length < 0
    || length > MAX_LOCAL_USER_CONTENT_PARTS
  ) {
    return false;
  }

  let textPartCount = 0;
  let textChars = 0;
  for (let index = 0; index < length; index += 1) {
    let part: unknown;
    try {
      if (!Object.hasOwn(raw, index)) return false;
      part = raw[index];
    } catch {
      return false;
    }
    if (!isValidUserContentPart(part)) return false;

    const record = part as Record<string, unknown>;
    if (ownField(record, "type") !== "text") continue;
    const text = ownField(record, "text");
    if (typeof text !== "string") return false;
    if (textPartCount >= MAX_LOCAL_USER_CONTENT_TEXT_PARTS) return false;
    if (text.length > MAX_LOCAL_USER_CONTENT_TEXT_CHARS - textChars) return false;
    textPartCount += 1;
    textChars += text.length;
  }
  return true;
}

const IMPORTABLE_TOOL_SOURCES: ReadonlySet<string> = new Set(["builtin", "plugin", "mcp"]);
const IMPORTABLE_TOOL_CATEGORIES: ReadonlySet<string> =
  new Set(["read", "write", "shell", "network", "meta"]);

function isValidOptionalMember(value: unknown, allowed: ReadonlySet<string>): boolean {
  return value === undefined || (typeof value === "string" && allowed.has(value));
}

function isValidOptionalString(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && value.length > 0);
}

function isValidToolCallBlock(call: unknown): boolean {
  if (!call || typeof call !== "object" || Array.isArray(call)) return false;
  const c = call as Record<string, unknown>;
  // Accept exported registry origin only after validating every value.
  if (!hasOnlyKeys(c, ["id", "name", "input", "source", "category", "pluginId", "mcpServerId", "via", "viaInput", "fileBatch"])) {
    return false;
  }
  return (
    typeof c.id === "string" &&
    typeof c.name === "string" &&
    !!c.input &&
    typeof c.input === "object" &&
    !Array.isArray(c.input) &&
    isValidOptionalMember(c.source, IMPORTABLE_TOOL_SOURCES) &&
    isValidOptionalMember(c.category, IMPORTABLE_TOOL_CATEGORIES) &&
    isValidOptionalString(c.pluginId) &&
    isValidOptionalString(c.mcpServerId) &&
    (c.via === undefined || c.via === "call_tool" || (c.via === "read_file" && c.name === "read_tool_result_chunk" && c.viaInput === undefined)) &&
    (c.viaInput === undefined || isRecord(c.viaInput)) &&
    (c.fileBatch === undefined || (isRecord(c.fileBatch) && c.via === undefined && c.viaInput === undefined))
  );
}

// Reject unknown message fields for the entire import; partial acceptance is forbidden.
function isValidImportedMessage(raw: unknown): raw is GenericMessage {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const m = raw as Record<string, unknown>;
  switch (m.role) {
    case "user": {
      // Accept exported meta but discard it during normalization so imports cannot forge identity or host compact boundaries.
      if (!hasOnlyKeys(m, ["role", "content", "meta"])) return false;
      const content = ownField(m, "content");
      if (content === UNREADABLE_FIELD) return false;
      if (typeof content === "string") return true;
      return hasValidUserContentPartComposition(content);
    }
    case "assistant": {
      // Like meta, what an export holds for the provider that wrote the row is accepted and discarded: a file cannot vouch for it.
      if (!hasOnlyKeys(m, ["role", "content", "thought", "thoughtVendor", "thinkingBlocks", "toolCalls", "meta"])) return false;
      if (typeof m.content !== "string") return false;
      if (m.thought !== undefined && typeof m.thought !== "string") return false;
      if (m.toolCalls !== undefined) {
        if (!Array.isArray(m.toolCalls) || !m.toolCalls.every(isValidToolCallBlock)) return false;
      }
      return true;
    }
    case "tool_result": {
      if (!hasOnlyKeys(m, ["role", "content", "toolName", "toolUseId", "isError", "meta"])) return false;
      if (typeof m.content !== "string") return false;
      if (typeof m.toolUseId !== "string") return false;
      if (m.toolName !== undefined && typeof m.toolName !== "string") return false;
      if (m.isError !== undefined && typeof m.isError !== "boolean") return false;
      return true;
    }
    default:
      return false;
  }
}

// Rebuild parsed records and normalize multipart data through the live IPC bounds.
function normalizeImportedMessage(message: GenericMessage): GenericMessage | null {
  switch (message.role) {
    case "user": {
      if (typeof message.content === "string") {
        return { role: "user", content: message.content };
      }
      const content = normalizeLocalUserContentParts(message.content);
      return content && content.length === message.content.length ? { role: "user", content } : null;
    }
    case "assistant":
      return {
        role: "assistant",
        content: message.content,
        ...(message.thought !== undefined ? { thought: message.thought } : {}),
        ...(message.toolCalls !== undefined ? {
          // A file from elsewhere could carry text in viaInput that only the provider would see; the call is rebuilt from `input`.
          // Imported sessions use the standard catalog with a separate result reader.
          toolCalls: message.toolCalls.map(({ viaInput: _written, fileBatch: _batch, via, ...call }) =>
            via === "call_tool" ? { ...call, via } : call),
        } : {}),
      };
    case "tool_result":
      return {
        role: "tool_result",
        toolUseId: message.toolUseId,
        content: message.content,
        ...(message.toolName !== undefined ? { toolName: message.toolName } : {}),
        ...(message.isError !== undefined ? { isError: message.isError } : {}),
      };
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string") return null;
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

function hasParentSubAgentReference(
  messages: GenericMessage[],
  childSessionId: string,
): boolean {
  const resultByToolUseId = new Map<string, Record<string, unknown> | null>();
  for (const message of messages) {
    if (message.role === "tool_result") {
      resultByToolUseId.set(message.toolUseId, parseJsonRecord(message.content));
    }
  }

  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.toolCalls)) continue;
    for (const toolCall of message.toolCalls) {
      if (toolCall.name !== "agent_spawn") continue;
      const input = asRecord(toolCall.input) ?? {};
      const result = resultByToolUseId.get(toolCall.id) ?? null;
      const linkedIds = [
        typeof input.resumeId === "string" ? input.resumeId : undefined,
        typeof result?.childSessionId === "string" ? result.childSessionId : undefined,
        typeof result?.resumeId === "string" ? result.resumeId : undefined,
      ];
      if (!linkedIds.includes(childSessionId)) continue;
      return true;
    }
  }
  return false;
}

interface ImportValidationResult {
  ok: boolean;
  messages: GenericMessage[];
  error?: string;
}

// Reject the whole import on any invalid message; never import a partial batch.
function validateImportedSessionJson(raw: unknown): ImportValidationResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, messages: [], error: "invalid-file-shape" };
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.sessionId !== "string" || typeof r.exportedAt !== "string" || !Array.isArray(r.messages)) {
    return { ok: false, messages: [], error: "invalid-file-shape" };
  }
  if (r.messages.length === 0) {
    return { ok: false, messages: [], error: "empty-messages" };
  }
  if (r.messages.length > MAX_IMPORTED_MESSAGES) {
    return { ok: false, messages: [], error: "too-many-messages" };
  }
  const messages: GenericMessage[] = [];
  for (const candidate of r.messages) {
    if (!isValidImportedMessage(candidate)) {
      return { ok: false, messages: [], error: "invalid-message-shape" };
    }
    const normalized = normalizeImportedMessage(candidate);
    if (!normalized) {
      return { ok: false, messages: [], error: "invalid-message-shape" };
    }
    messages.push(normalized);
  }
  return { ok: true, messages };
}

interface MemoryProjectOptions {
  projectRoot?: string;
  projectName?: string;
  includeUnscoped?: boolean;
}

type MemoryProjectOptionsResolution =
  | { ok: true; options: MemoryProjectOptions }
  | { ok: false; error: "project-not-allowed" };

function normalizeMemoryProjectString(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxChars) : undefined;
}

function parseMemoryProjectOptions(raw: unknown): MemoryProjectOptionsResolution {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: true, options: {} };
  }
  const record = raw as Record<string, unknown>;
  const projectRoot = normalizeMemoryProjectString(record.projectRoot, MAX_MEMORY_PROJECT_ROOT_CHARS);
  const projectName = normalizeMemoryProjectString(record.projectName, MAX_MEMORY_PROJECT_NAME_CHARS);
  const resolved = resolveAuthorizedWorkspaceProject(projectRoot, projectName);
  if (!resolved.authorized || !resolved.project) return PROJECT_NOT_ALLOWED;
  return {
    ok: true,
    options: {
      projectRoot: resolved.project.projectRoot,
      projectName: resolved.project.projectName,
      ...(resolved.project.isDefault === true ? { includeUnscoped: true } : {}),
      ...(record.includeUnscoped === true && resolved.project.isDefault === true ? { includeUnscoped: true } : {}),
    },
  };
}

export type { SerializedHistoryMessage } from "../../shared/chat-history.js";

// Undo tokens are host-minted UUIDs; anything else never reaches the undo records.
const UNDO_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Resolve durable row ids; transcript entry ordinals differ from stored row ordinals.
function historyIndexOfMessageId(history: GenericMessage[], messageId: string): number {
  return history.findIndex((m) => m.meta?.messageId === messageId);
}

/** Rows after a user's message that do not answer it: the host's stored re-prompt and an assistant round with no text and no tool call. */
function isUnansweredTail(message: GenericMessage): boolean {
  if (message.role === "user") return message.meta?.reasoningNudge === true;
  return message.role === "assistant" && message.content.length === 0 && (message.toolCalls?.length ?? 0) === 0;
}

function latestReviewTurnId(loop: ConversationLoop): string | undefined {
  const latest = loop.getHistory().getMessages().findLast(isUserTurnMessage);
  return typeof latest?.meta?.messageId === "string" ? latest.meta.messageId : undefined;
}

// Rewind returns the complete original input or refuses without truncating history.
function restorableRewindInput(
  message: Extract<GenericMessage, { role: "user" }>,
): { ok: true; text: string } | { ok: false; error: string } {
  if (typeof message.content !== "string") {
    if (message.content.some((part) => part.type !== "text")) {
      return { ok: false, error: "attachment-not-restorable" };
    }
    if (countResourceAttachmentFences(message.content) > 0) {
      return { ok: false, error: "attachment-not-restorable" };
    }
  }
  // Restore canonical user text, never a host routing wrapper.
  const displayText = message.meta?.displayText;
  if (typeof displayText === "string") return { ok: true, text: displayText };
  if (typeof message.content === "string") return { ok: true, text: message.content };
  return { ok: true, text: userContentText(message.content) };
}

/** Which linked schedules go with each deleted conversation; a conversation not in the map keeps its schedules. */
export interface ConversationDeleteOptions {
  readonly schedulesToDelete?: ReadonlyMap<string, readonly string[]>;
}

export type ConversationDeleteResults = Array<{ sessionId: string } & ChatSessionDeleteResult>;

let conversationDeleter: ((ids: readonly string[], options: ConversationDeleteOptions) => Promise<ConversationDeleteResults>) | undefined;
let conversationTurnHolder: ((id: string) => boolean) | undefined;

/**
 * Delete conversations through the same guards as the sidebar's Delete, after the caller has its own consent: each one is
 * refused while a turn holds it, and its shell tasks, session-scoped permissions and input queue end with it.
 */
export async function deleteConversations(ids: readonly string[], options: ConversationDeleteOptions = {}): Promise<ConversationDeleteResults> {
  if (!conversationDeleter) throw new Error("chat handlers are not registered");
  return conversationDeleter(ids, options);
}

/** Whether a running turn holds the conversation, by the same test Delete refuses it with. */
export function isConversationHeldByTurn(id: string): boolean {
  if (!conversationTurnHolder) throw new Error("chat handlers are not registered");
  return conversationTurnHolder(id);
}

/** What chat registration hands back to boot: the memory map's local embedder, for memory retrieval's optional embeddings. */
export interface ChatRegistration {
  memoryRetrievalEmbedder: MemoryRetrievalEmbedder;
}

/** A turn is answered when it settles, so only its own end or Stop bounds it. */
const TURN_DEADLINE_MS = Number.MAX_SAFE_INTEGER;

export function registerChatHandlers(deps: IpcDeps): ChatRegistration {
  const {
    conversationLoop,
    settingsService,
    memoryManager,
    memorySaveNotices,
    starredStore,
    askUserQuestionGate,
    preferenceRefreshService,
    memoryConsolidationService,
    personaPromptStore,
    getMainWindow,
  } = deps;
  // A branch click's gesture becomes the auto-continue's authority. Preload consumes the click's token as the branch request is sent, so the
  // fork and the target's load may take as long as they need; main holds the minted intent for exactly that branch: this group, the source
  // session it forked, the target session it created, and the loop's session epoch at the fork. The loop advances that epoch on every
  // change of its session identity, whatever the path (new chat, tile release, fork, resume, load), so the grant is good only while
  // the loop's one session change since the fork is the load of the target: any other swap in between, including leaving and coming
  // back to the target, moves the epoch past it. The continue spends it once; a wrong session, a second use or a newer branch refuses
  // it, and an unredeemed grant lapses after a bound counted from the fork's completion that a normal load never approaches.
  const BRANCH_CONTINUATION_TTL_MS = 10 * 60_000;
  interface BranchContinuation {
    readonly id: string;
    readonly sourceSessionId: string;
    readonly targetSessionId: string;
    readonly issuedAt: number;
    /** The loop's session epoch at the fork; the target's load is the one session change allowed after it. */
    readonly sourceEpoch: number;
    readonly intent: UserKeyboardIntent;
  }
  const branchContinuations = new WeakMap<object, BranchContinuation>();
  const redeemBranchContinuation = (
    group: object, loop: ConversationLoop, id: unknown, sessionId: string,
  ): UserKeyboardIntent | undefined => {
    const pending = branchContinuations.get(group);
    branchContinuations.delete(group);
    if (!pending || typeof id !== "string" || id !== pending.id) return undefined;
    if (pending.targetSessionId !== sessionId || loop.getSessionId() !== sessionId) return undefined;
    if (loop.getSessionEpoch() !== pending.sourceEpoch + 1) return undefined;
    // The target must still be the fork of the session this branch came from.
    const branch = metadataIfReadable(memoryManager.sessions.readSessionMetadataStrict(sessionId));
    if (branch?.parentSessionId !== pending.sourceSessionId) return undefined;
    if (Date.now() - pending.issuedAt > BRANCH_CONTINUATION_TTL_MS) return undefined;
    return pending.intent;
  };

  // Production transports share one host-owned runtime; registrar tests use a private instance.
  const STREAMING_ACTIVE = "streaming-active" as const;
  type StreamTurnTransport = {
    readonly sessionId: string;
    readonly sink: ConversationStreamEventSink;
    readonly abortSignal?: AbortSignal;
    readonly afterCompletion?: (callback: () => void) => void;
  };
  // Each tiled group owns its loop, leases, streams, and replay paths.
  const createGroupTurns = (
    loop: ConversationLoop,
    surfaceRuntime: ConversationSurfaceRuntime,
    buildSink: (streamId?: number) => ConversationStreamEventSink,
    groupDeps: IpcDeps,
  ) => {
    const trackStreamTurn = <T>(factory: (signal: AbortSignal) => Promise<T>): Promise<T> =>
      surfaceRuntime.activity.trackTurn(factory);
    const tryTrackStreamTurn = <T>(factory: (signal: AbortSignal) => Promise<T>): Promise<T> | null =>
      surfaceRuntime.activity.tryTrackTurn(factory);
    const trackSessionMutation = <T>(factory: () => Promise<T>): Promise<T> | null =>
      surfaceRuntime.activity.trackMutation(() => {
        loop.cancelSuggestedReplies?.();
        return factory();
      });
    const allocateStreamId = () => surfaceRuntime.activity.allocateStreamId();
    const createStreamTurnTransport = (): StreamTurnTransport => {
      const streamId = allocateStreamId();
      const publish = buildSink(streamId);
      const sink: ConversationStreamEventSink = event => {
        if (event.kind === "turn.started" && event.replayState === "pending") {
          surfaceRuntime.replay = { streamId, state: "pending" };
        } else if (event.kind === "user.message" && event.replayState === "accepted") {
          surfaceRuntime.replay = { streamId, state: "accepted" };
        } else if ((event.kind === "turn.completed" || event.kind === "turn.error") && surfaceRuntime.replay?.streamId === streamId) {
          delete surfaceRuntime.replay;
        }
        publish(event);
      };
      return { sink, sessionId: loop.getSessionId() };
    };
    const runStreamTurn = async (
      { sink, sessionId, abortSignal, afterCompletion }: StreamTurnTransport,
      intent: VerifiedUserKeyboardIntent,
      input: string,
      attachments: import("../../engine/llm/types.js").UserContentPart[] | undefined,
      rolePrompt: ActiveRolePrompt | undefined,
      displayText: string | undefined,
      replayFrom: { from: number; replacesMessageId: string } | "resume",
      thinkingOverride?: RunTurnOptions["thinkingOverride"],
    ) => {
      // A staged envelope keeps its original provenance even when replayed by a click.
      const stagedOrigin = parseStagedEnvelope(input)?.kind.inputOrigin;
      const sessionEpoch = loop.sessionEpoch;
      let accepted = replayFrom === "resume";
      const result = await runStreamedTurn(
        loop,
        input,
        sink,
        {
          settingsService,
          ...(abortSignal ? { abortSignal } : {}),
          ...(stagedOrigin ? { inputOrigin: stagedOrigin } : {
            inputOrigin: "user-keyboard" as const, keyboard: { intent, sessionId },
            suggestionInput: displayText ?? input, afterCompletion,
          }),
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
          ...(rolePrompt ? { rolePrompt } : {}),
          ...(thinkingOverride ? { thinkingOverride } : {}),
          ...(displayText !== undefined ? { displayText } : {}),
          ...(replayFrom === "resume" ? { resumesInterruptedTurn: true } : {
            replay: { ...replayFrom, accept() { loop.getHistory().truncate(replayFrom.from); accepted = true; } },
          }),
        },
      );
      if (accepted || loop.sessionEpoch !== sessionEpoch) await markMainActiveAfterTurn(groupDeps, input, stagedOrigin ?? "user-keyboard");
      return result;
    };
    const tryStreamTurn = <T>(
      factory: (transport: StreamTurnTransport) => Promise<T>,
    ): Promise<T | typeof INPUT_ATTESTATION_REFUSED> | null => {
      const transport = createStreamTurnTransport();
      return tryTrackStreamTurn((abortSignal) => {
        const completion = deferTurnCompletion(transport.sink);
        completion.publishAfterTurnSettles(surfaceRuntime.activity.onTurnSettled);
        return factory({ ...transport, sink: completion.sink, abortSignal, afterCompletion: completion.afterPublish }).catch((error: unknown) => {
          if (error instanceof InputAttestationError) return INPUT_ATTESTATION_REFUSED;
          throw error;
        });
      });
    };

    const continueFromLastUserTurnWithinLease = async (
      opts: { requireTerminalUser: boolean; userKeyboardIntent: VerifiedUserKeyboardIntent; thinkingOverride?: RunTurnOptions["thinkingOverride"] },
      transport: StreamTurnTransport,
    ) => {
      const messages = loop.getHistory().getMessages();
      if (messages.length === 0) return { ok: false, error: "no-user-message" };
      let lastUserIdx = messages.length - 1;
      let retriedGuidance: { text: string; display: string }[] = [];
      let unsentSteering = false;
      // Host-exit interruption resumes persisted progress rather than replaying the user's last request.
      const resumeInterrupted = opts.requireTerminalUser && endsInHostExitInterruption(messages);
      if (resumeInterrupted) {
        lastUserIdx = messages.findLastIndex(isUserTurnMessage);
      } else if (opts.requireTerminalUser) {
        // A stored re-prompt and the empty reasoning rounds around it carry no answer: the user's message is still the one unanswered.
        // Without a re-prompt in that tail the rule is unchanged: the last row itself must be the user's.
        let unansweredFrom = lastUserIdx;
        while (unansweredFrom >= 0 && isUnansweredTail(messages[unansweredFrom]!)) unansweredFrom -= 1;
        if (messages.slice(unansweredFrom + 1).some((message) => message.meta?.reasoningNudge === true)) lastUserIdx = unansweredFrom;
        if (messages[lastUserIdx]?.role !== "user") {
          return { ok: false, error: "last-message-not-user" };
        }
      } else {
        // Retry re-runs the latest turn from its own start row and never crosses into an older turn. A turn another
        // principal started (an agent message) is not the user's to replay, so it is refused and kept.
        lastUserIdx = messages.findLastIndex(isTurnStartMessage);
        const start = messages[lastUserIdx];
        if (start !== undefined && !isUserTurnMessage(start)) return { ok: false, error: "no-user-message" };
        // The user's verified guide rows are part of the turn and go back as the model received them. Host guidance, hook
        // context, the re-prompt and composer-queue steering (no keyboard proof) are not re-sent; the last is reported.
        const inTurn = messages.slice(lastUserIdx + 1);
        retriedGuidance = inTurn.flatMap((message) => {
          if (message.role !== "user" || message.meta?.userGuidance !== true) return [];
          const text = userContentText(message.content);
          return [{ text, display: message.meta.displayText ?? text }];
        });
        unsentSteering = inTurn.some((message) => message.role === "user" && message.meta?.steering === true && message.meta.userGuidance !== true);
      }
      if (lastUserIdx < 0) return { ok: false, error: "no-user-message" };
      const lastUser = messages[lastUserIdx] as Extract<GenericMessage, { role: "user" }>;
      // Split text into prompt and non-text into attachments; display placeholders would duplicate attachments.
      const lastUserText = Array.isArray(lastUser.content)
        ? lastUser.content
            .filter((p): p is Extract<typeof p, { type: "text" }> => p.type === "text")
            .map((p) => p.text)
            .join("\n")
        : lastUser.content;
      const lastUserAttachments = Array.isArray(lastUser.content)
        ? lastUser.content.filter((p) => p.type !== "text")
        : undefined;
      const personaPromptId = personaPromptIdFromUserMessage(lastUser);
      if (!personaPromptId.ok) return { ok: false, error: personaPromptId.error };
      const personaPrompt = await resolvePersonaRolePrompt(personaPromptStore, personaPromptId.personaPromptId, conversationLoop.getSessionProjectRoot?.() ?? undefined);
      if (!personaPrompt.ok) return { ok: false, error: personaPrompt.error };
      if (resumeInterrupted) {
        const result = await runStreamTurn(
          transport,
          opts.userKeyboardIntent,
          t("be_conversationLoop.resumeInterruptedTurnInput"),
          undefined,
          personaPrompt.rolePrompt,
          t("be_conversationLoop.resumeInterruptedTurnDisplay"),
          "resume",
          opts.thinkingOverride,
        );
        return { ok: true, result };
      }
      const replacesMessageId = lastUser.meta?.messageId;
      if (!replacesMessageId) return { ok: false, error: "message-not-found" };
      // Preserve display text so resource replay does not expose folded fences in the user bubble.
      const storedDisplayText = (lastUser.meta as { displayText?: unknown } | undefined)?.displayText;
      const priorDisplayText = typeof storedDisplayText === "string" ? storedDisplayText : undefined;
      const replayed = retriedGuidance.length === 0 ? undefined
        : [{ text: lastUserText, display: priorDisplayText ?? lastUserText }, ...retriedGuidance];
      const replayInput = replayed === undefined ? lastUserText : replayed.map((part) => part.text).join("\n\n");
      const result = await runStreamTurn(
        transport,
        opts.userKeyboardIntent,
        replayInput,
        lastUserAttachments,
        personaPrompt.rolePrompt,
        replayed === undefined ? priorDisplayText : formatQueueDisplay(replayed.map((part) => ({ text: part.display }))),
        { from: lastUserIdx, replacesMessageId },
        opts.thinkingOverride,
      );
      return { ok: true, result, ...(unsentSteering ? { notice: RETRY_STEERING_NOT_RESENT } : {}) };
    };
    const continueFromLastUserTurn = async (
      opts: { requireTerminalUser: boolean; userKeyboardIntent: VerifiedUserKeyboardIntent; thinkingOverride?: RunTurnOptions["thinkingOverride"] },
      expectedSessionId?: string,
    ) => {
      const turn = tryStreamTurn(async (transport) => {
        if (expectedSessionId !== undefined && expectedSessionId !== loop.getSessionId()) {
          return { ok: false, error: "session-mismatch" };
        }
        return continueFromLastUserTurnWithinLease(opts, transport);
      });
      return turn ?? { ok: false, error: STREAMING_ACTIVE };
    };
    return {
      trackStreamTurn,
      trackSessionMutation,
      allocateStreamId,
      runStreamTurn,
      tryStreamTurn,
      continueFromLastUserTurnWithinLease,
      continueFromLastUserTurn,
    };
  };
  type GroupTurns = ReturnType<typeof createGroupTurns>;
  const endsInHostExitInterruption = (messages: readonly GenericMessage[]): boolean => {
    const tail = messages[messages.length - 1];
    return tail?.role === "assistant"
      && tail.meta?.interrupted === true
      && tail.meta.interruptedBy === "host-exit";
  };

  /** `sender` is undefined for the tile that follows the primary window. */
  interface TilePlace { readonly tileId: string; readonly label: string; readonly document?: AbortSignal; readonly sender?: WebContents }
  const asGroupPlace = ({ document, tileId, label }: TilePlace): ChatGroupPlace => {
    if (!document) throw new Error("A tile without a page cannot take a conversation");
    return { document, tileId, label };
  };
  const HOME_PLACE: TilePlace = { tileId: MAIN_CHAT_GROUP_ID, label: MAIN_CHAT_GROUP_ID };
  interface ChatGroupContext {
    address: CoreTurnLoop;
    loop: ConversationLoop;
    deps: IpcDeps;
    surfaceRuntime: ConversationSurfaceRuntime;
    record?: ChatGroupRecord;
    /** The tile that shows the conversation; it changes when the conversation moves. Undefined while no tile does. */
    place: TilePlace | undefined;
    liveTurn: ReturnType<typeof createLiveTurnFrames>;
    commandPort: ConversationCommandPort;
    buildSink: (streamId?: number) => ConversationStreamEventSink;
    turns: GroupTurns;
    inputQueue?: ConversationInputBinding;
    resetting?: boolean;
    /** Its page loads again and has not asked for it yet. */
    unasked?: boolean;
    /** What its tile on a paired computer was last told. */
    waitsHere?: boolean;
  }
  const lifecycle = deps.chatGroupLifecycle;
  const runtimeOf = (record: ChatGroupRecord) => record.runtime as ChatGroupContext | undefined;
  const isGroupActive = (group: ChatGroupContext) => !group.record || lifecycle?.isActive(group.record) === true;
  const logRetirementError = (error: unknown) => log.warn({ err: error }, "chat group retirement failed");
  const isPrimaryGroup = (group: ChatGroupContext): boolean => group.place?.label === MAIN_CHAT_GROUP_ID;
  const chatGroupRuntimes = (records: ChatGroupRecord[] | undefined) =>
    [mainGroup, ...(records?.flatMap((record) => {
      const runtime = runtimeOf(record);
      return runtime ? [runtime] : [];
    }) ?? [])];
  const groupHolding = (sessionId: string) => chatGroupRuntimes(lifecycle?.held())
    .find(({ loop }) => loop.getSessionId() === sessionId || loop.getSessionLoadTarget?.() === sessionId);
  const activeGroupHolding = (sessionId: string) => chatGroupRuntimes(lifecycle?.active())
    .find(({ loop }) => loop.getSessionId() === sessionId);
  // Primary frames follow the primary window, never the active window, whose tile ids may collide.
  const groupTargetContents = (owner: WebContents | null): WebContents | undefined => {
    if (owner) return owner.isDestroyed() ? undefined : owner;
    const primary = getPrimaryMainWindow();
    if (primary) return primary.webContents;
    return getMainWindows().length === 0 ? getMainWindow()?.webContents : undefined;
  };
  const contentsOf = ({ place }: ChatGroupContext) => place && groupTargetContents(place.sender ?? null);
  const chatFrames = createChatDeltaSender<ChatGroupContext>((group, channel, payload) => {
    sendToWebContents(contentsOf(group), channel, { ...payload, chatGroupId: group.place?.tileId }, log);
  });
  /** The paired computer whose tile this is: nothing in it runs as the person at this one. */
  const environmentOf = ({ place }: ChatGroupContext) => place?.sender && remoteEnvironmentOf(place.sender);
  /** The user of a paired computer whose tile this is, or undefined for the person here; `null` once that user may send nothing any more. */
  const remoteSpeakerIn = (group: ChatGroupContext) => {
    const environment = environmentOf(group);
    const remote = environment && remoteControllerAuthorityFor(environment.remoteUser);
    if (!isRemoteControllerAuthorityCurrent(remote)) return null;
    return environment && remote && { abortSignal: environment.ended, remoteControllerAuthority: bindRemoteControllerToSession(remote, group.loop.getSessionId()) };
  };
  /** The one way in which a text goes into a chat without a press of Send: what waited in its queue, and its goal. */
  const sendInChat = (
    group: ChatGroupContext,
    payload: { input: string; inputOrigin?: "app-emitted"; sendRequestId?: string },
    ctx: Pick<ChatSendContext, "keyboardIntent" | "queueAdmission" | "continuesGoal" | "trackStreamTurn">,
  ): Promise<ChatSendResult> | undefined => {
    const { loop, surfaceRuntime: { activity, timeline } } = group;
    const speaker = remoteSpeakerIn(group);
    if (speaker === null) return undefined;
    return handleChatSend(group.deps, {
      inputOrigin: speaker ? "tailnet-surface" : ctx.keyboardIntent ? "user-keyboard" : "queue-auto",
      ...payload,
      ...(ctx.keyboardIntent ? { userActivation: true } : {}),
      expectedSessionId: loop.getSessionId(),
    }, {
      ...ctx,
      ...speaker,
      createStreamEventSink: (streamId, sendRequestId) => createPlatformConversationEventSink(timeline, {
        conversationId: loop.getSessionId(),
        turnId: createPlatformTurnId(streamId),
        ...(sendRequestId === undefined ? {} : { sendRequestId }),
      }),
      allocateStreamId: activity.allocateStreamId,
      onTurnSettled: activity.onTurnSettled,
    });
  };
  const registerGroupApprovalOwner = (group: ChatGroupContext): void => {
    if (!isGroupActive(group)) return;
    const contents = groupTargetContents(group.place?.sender ?? null);
    // Only the host's registered app window may own this group's approvals: the one that shows it, for a paired computer its own.
    const window = contents && mainWindowForContents(contents);
    updateApprovalSurface({ kind: "attach", sessionId: group.loop.getSessionId(), surface: surfaceForContents(window?.webContents) });
    askUserQuestionGate?.refreshRecipients();
  };
  setSessionContentsLookup((sessionId) => {
    const holder = activeGroupHolding(sessionId);
    return (holder && contentsOf(holder)) ?? null;
  });
  setConversationsIn((contents) => {
    const groups = [...chatGroupRuntimes(lifecycle?.active())].filter((group) => group.place?.sender === contents);
    const running = groups.some((group) => group.surfaceRuntime.activity.isBusy() || group.loop.hasActiveTurn());
    return { running, begun: running || groups.some((group) => group.loop.getHistory().length > 0) };
  });
  // A connected schedule's turn, through the host-submitted path goal revival uses. It runs only in a free tile (the main conversation
  // counts, with or without a window; an ask follows the approval gate's usual surface rules); a busy tile is skipped, never queued. The
  // schedule's task counts like the person's own message where a window shows the chat (owner decision 2027-01-01); elsewhere the turn runs
  // without the chat's answers, and ConversationLoop.runTurn keeps that for the turn (resolveTurnExtensionPolicy inherits it).
  setRoutineChatWaker(async (sessionId, { input, displayText, scope, withheld }) => {
    // The main conversation is a group too (registered before this waker), so this also finds a windowless main loop.
    const holder = groupHolding(sessionId);
    if (!holder) return { status: "not-open" };
    if (!isGroupActive(holder) || holder.surfaceRuntime.activity.isBusy() || holder.loop.hasActiveTurn()) return { status: "busy" };
    let needsApproval = false;
    let admitted = false;
    const watched = contentsOf(holder) !== undefined;
    const running = holder.surfaceRuntime.activity.tryTrackTurn(() => {
      const sink = holder.buildSink(holder.turns.allocateStreamId());
      const completion = deferTurnCompletion((event) => {
        if (event.kind === "tool.completed" && event.isError && event.hostDenial === "no-approver") needsApproval = true;
        sink(event);
      });
      completion.publishAfterTurnSettles(holder.surfaceRuntime.activity.onTurnSettled);
      const run = () => runStreamedTurn(
        holder.loop,
        input,
        completion.sink,
        // Scheduled text is host-authored, not the user's keyboard; the row carries the scheduled-prompt marker.
        { settingsService, inputOrigin: "agent-message", displayText, hostSubmitted: true, routineScope: scope,
          onInputAccepted: () => { admitted = true; }, ...(watched ? { watchedSchedule: true as const } : {}) },
      );
      return watched ? run() : withheld(run);
    });
    if (!running) return { status: "busy" };
    const result = await running;
    const reason = routineFailureWithHostDenial(admitted ? routineTurnFailure(result) : t("be_routineEngine.inputRefused"), needsApproval);
    return reason === undefined ? { status: "ran" } : { status: "failed", reason };
  });
  // Scope secondary tile ids by window so independently numbered renderers never share loops.
  const scopedGroupKey = (owner: WebContents | null, rendererGroupId: string): string =>
    owner ? `window-${owner.id}:${rendererGroupId}` : rendererGroupId;
  const ownerOf = (sender: unknown): WebContents | null =>
    isSecondaryMainWindowContents(sender) ? sender as WebContents : null;
  let groupCount = 0;
  const chatGroupContext = (
    place: TilePlace,
    record?: ChatGroupRecord,
  ): ChatGroupContext => {
    const isMain = record === undefined;
    const loop = record ? record.loop : conversationLoop;
    if (!loop) throw new Error("Chat group has no allocated loop");
    // Read when asked for: the conversation can move to another tile.
    const groupDeps: IpcDeps = isMain ? deps : {
      ...deps, conversationLoop: loop,
      get chatGroupId() { return context.place?.label; },
      get remoteUser() { return environmentOf(context)?.remoteUser; },
    };
    // Only the primary group receives the runtime shared with external transports.
    const surfaceRuntime = isMain
      ? deps.conversationSurfaceRuntime ?? createConversationSurfaceRuntime()
      : createConversationSurfaceRuntime();
    let unbindTransition: (() => void) | undefined;
    const detach: (() => void)[] = [];
    let releasePublication: (() => void) | undefined;
    if (record) {
      const activity = surfaceRuntime.activity;
      record.seal = (reason) => {
        chatFrames.flush();
        activity.sealForRetirement();
        for (const dispose of detach.splice(0)) dispose();
        const cancellation = new Error(reason);
        activity.abortActiveTurn(cancellation);
        loop.abortCurrentTurn(cancellation);
        updateApprovalSurface({ kind: "release", sessionId: loop.getSessionId() });
        askUserQuestionGate?.refreshRecipients();
      };
      let disposed = false;
      record.cleanup = async () => {
        const admission = await waitForAdmission(activity);
        let transferred: BrokerOwnedSessionCleanupError | undefined;
        try {
          await admission.owner?.catch(() => undefined);
          await waitForLoopTransition(loop);
          await loop.runSessionTransition("chat-group-release", (lease) => loop.cleanupSession(lease));
        } catch (error) {
          if (!(error instanceof BrokerOwnedSessionCleanupError) || error.report.state !== "cleanup-unproven") throw error;
          transferred = error;
        } finally {
          try {
            if (!disposed) {
              disposed = true;
              releasePublication?.();
              unbindTransition?.();
            }
          } finally {
            admission.release();
          }
        }
        if (transferred) {
          lifecycle?.finalize(record);
          throw transferred;
        }
      };
    }
    unbindTransition = surfaceRuntime.activity.bindSessionTransitionGuard(
      () => loop.isSessionTransitioning?.() ?? false,
      (notify) => loop.onSessionTransitionSettled?.(notify) ?? (() => undefined),
    );
    const commandPort = isMain
      ? deps.conversationCommandPort ?? createConversationCommandPort(groupDeps, surfaceRuntime)
      : createConversationCommandPort(groupDeps, surfaceRuntime);
    const liveTurn = createLiveTurnFrames();
    if (record) groupCount += 1;
    const address: CoreTurnLoop = record ? `group:${groupCount}` : "main";
    detach.push(desktopTurnStream(address, surfaceRuntime.timeline, { includeAnswerSucceeded: true }, (channel, payload, moreQueued) => {
      if (record && !lifecycle?.isActive(record)) return;
      liveTurn.note(payload);
      // The lists of the other windows learn of a conversation begun from afar, and of its title.
      if (environmentOf(context) && (payload.type === "user_message" || payload.type === "done")) {
        chatFrames.flush();
        broadcastToAppWindows(deps, CHANNELS.chat.sessionsChanged);
      }
      chatFrames.send(context, channel, payload, moreQueued);
    }));
    const buildGroupSink = (streamId?: number): ConversationStreamEventSink =>
      createPlatformConversationEventSink(surfaceRuntime.timeline, {
        conversationId: loop.getSessionId(),
        ...(streamId === undefined ? {} : { turnId: createPlatformTurnId(streamId) }),
      });
    const turns = createGroupTurns(loop, surfaceRuntime, buildGroupSink, groupDeps);
    detach.push(surfaceRuntime.activity.onTurnAcquired(() => loop.cancelSuggestedReplies?.()));
    releasePublication = isMain ? undefined : deps.conversationSurfaceRuntime?.publication.add(surfaceRuntime.activity);
    const context: ChatGroupContext = {
      address, record, place, liveTurn,
      loop,
      deps: groupDeps,
      surfaceRuntime,
      commandPort,
      buildSink: buildGroupSink,
      turns,
    };
    surfaceRuntime.waitingMessages = (sessionId) => loop.getSessionId() === sessionId ? context.inputQueue : undefined;
    detach.push(() => context.inputQueue?.retire());
    // Goal revival belongs to the group's held session and starts only after its turn lease releases.
    if (deps.sessionGoalStore) {
      const revival = createSessionGoalRevival({
        goals: deps.sessionGoalStore,
        activity: surfaceRuntime.activity,
        currentSessionId: () => loop.getSessionId(),
        // Released groups cannot revive goals for conversations no longer on screen.
        isAttached: () => {
          return isGroupActive(context) && contentsOf(context) !== undefined && remoteSpeakerIn(context) !== null;
        },
        isBusy: () => surfaceRuntime.activity.isBusy(),
        hasActiveTurn: () => loop.hasActiveTurn(),
        tryTakeTurn: (body) => surfaceRuntime.activity.tryTrackTurn(body),
        runTurn: async ({ input, displayText }, signal) => {
          // A continuation is a message of this chat like any other (owner answer 2027-01-02). The revival holds the lease of the turn already.
          const result = await sendInChat(context, { input }, { continuesGoal: { displayText }, trackStreamTurn: (factory) => factory(signal) });
          if (result && "ok" in result) throw new Error(result.error);
        },
      });
      detach.push(surfaceRuntime.timeline.subscribe(({ event }) => revival.observe(event)).unsubscribe);
      detach.push(surfaceRuntime.activity.onIdle(revival.reviveIfDue));
      // Idle goal resume must explicitly start a turn; there is no prior turn to trigger revival.
      detach.push(deps.sessionGoalStore.onChange((sessionId) => {
        if (sessionId === loop.getSessionId()) revival.reviveIfDue();
      }, surfaceRuntime.activity));
    }
    if (record) lifecycle?.activate(record, context);
    registerGroupApprovalOwner(context);
    return context;
  };

  // Require the preload-stamped group id; omission must not address the primary conversation.
  const isNativeGroupFrame = (event: IpcMainInvokeEvent): boolean => {
    const contents = event.sender;
    if (!contents || contents.isDestroyed() || event.senderFrame !== contents.mainFrame) return false;
    const window = mainWindowForContents(contents);
    return window !== null && !window.isDestroyed() && window.webContents === contents;
  };
  let primaryInputDocument: AbortSignal | undefined;
  const rendererDocuments = new WeakMap<WebContents, AbortController>();
  const watchRendererLifetime = (contents: WebContents): AbortSignal => {
    const known = rendererDocuments.get(contents);
    if (known) return known.signal;
    const document = new AbortController();
    rendererDocuments.set(contents, document);
    const invalidate = (reason: string) => {
      chatFrames.flush();
      const previous = rendererDocuments.get(contents);
      if (!previous) return;
      const next = new AbortController();
      rendererDocuments.set(contents, next);
      // A page that loads again has the tiles it had, and asks for them: their conversations go on meanwhile.
      if (reason !== "window closed") {
        for (const record of lifecycle?.active() ?? []) {
          const group = record.document === previous.signal ? runtimeOf(record) : undefined;
          if (!group) continue;
          const place = { tileId: record.tileId, label: record.label, document: next.signal };
          lifecycle?.move(record, place);
          group.place = { ...place, sender: contents };
          group.unasked = true;
          // Waiting messages end with the page that holds them, as in the first tile.
          group.inputQueue?.retire();
          group.inputQueue = undefined;
          setTimeout(() => {
            if (group.unasked && record.document === next.signal) void lifecycle?.retire(record, "tile not shown again").catch(logRetirementError);
          }, TILE_RETURNS_MS).unref();
        }
      }
      previous.abort();
      if (primaryInputDocument === previous.signal) {
        mainGroup.inputQueue?.retire();
        mainGroup.inputQueue = undefined;
        primaryInputDocument = undefined;
      }
      if (mainGroup.place?.document === previous.signal) void endMainGroupAway().catch(logRetirementError);
      lifecycle?.invalidate(previous.signal, reason, logRetirementError);
    };
    contents.on("did-navigate", () => invalidate("renderer reloaded"));
    contents.on("did-fail-provisional-load", (_event, errorCode, _description, _url, isMainFrame) => {
      if (isMainFrame && errorCode !== -3 /* ERR_ABORTED */) invalidate("renderer load failed");
    });
    contents.on("render-process-gone", () => invalidate("renderer process gone"));
    contents.on("destroyed", () => invalidate("window closed"));
    return document.signal;
  };

  const captureGroupAddress = (event: IpcMainInvokeEvent, chatGroupId: unknown, channel: string) => {
    if (!validateHostRendererSender(event) || !isNativeGroupFrame(event)) {
      auditUnauthorized(channel);
      throw new Error("unauthorized-frame");
    }
    if (typeof chatGroupId !== "string" || !chatGroupId.trim()) throw new Error("chat-group-required");
    const id = chatGroupId.trim();
    const sender = event.sender;
    const frame = event.senderFrame;
    const owner = ownerOf(sender);
    const document = watchRendererLifetime(sender);
    const label = scopedGroupKey(owner, id);
    const isCurrent = () => !document.aborted && !sender.isDestroyed() && sender.mainFrame === frame;
    return { id, sender, document, label, isCurrent };
  };

  /** The conversation a tile shows, also one that is ending. */
  const groupInTile = ({ document, id, label }: Pick<ReturnType<typeof captureGroupAddress>, "document" | "id" | "label">): ChatGroupContext | undefined => {
    const { place } = mainGroup;
    if (place === HOME_PLACE ? label === MAIN_CHAT_GROUP_ID : place?.document === document && place.tileId === id) return mainGroup;
    const record = lifecycle?.lookup(document, id);
    return record && runtimeOf(record);
  };

  const resolveGroup = ({ id, sender, document, label, isCurrent }: ReturnType<typeof captureGroupAddress>) => {
    if (!isCurrent()) throw new ChatGroupAddressError("chat-group-closed");
    const existing = groupInTile({ document, id, label });
    if (existing) {
      if (!isGroupActive(existing)) throw new ChatGroupAddressError("chat-group-closed");
      existing.unasked = false;
      registerGroupApprovalOwner(existing);
      return existing;
    }
    if (label === MAIN_CHAT_GROUP_ID && !mainGroup.place) {
      placeMainGroup(HOME_PLACE);
      registerGroupApprovalOwner(mainGroup);
      return mainGroup;
    }
    if (!lifecycle) throw new Error("chat-groups-unavailable");
    const record = lifecycle.reserve(document, id, label);
    try {
      return chatGroupContext({ tileId: id, label, document, sender }, record);
    } catch (error) {
      void lifecycle.retire(record, "chat group construction failed").catch(logRetirementError);
      throw error;
    }
  };

  const groupOf = (event: IpcMainInvokeEvent, chatGroupId: unknown, channel: string) =>
    resolveGroup(captureGroupAddress(event, chatGroupId, channel));

  const allocatingGroup = async <T,>(
    event: IpcMainInvokeEvent, chatGroupId: unknown, channel: string, use: (group: ChatGroupContext, isCurrent: () => boolean) => T,
  ) => {
    const address = captureGroupAddress(event, chatGroupId, channel);
    let group: ChatGroupContext;
    try {
      group = resolveGroup(address);
    } catch (error) {
      if (!(error instanceof ChatGroupAddressError) || error.code !== "chat-group-limit-reached") throw error;
      await lifecycle?.reconcileCapacity(address.document);
      group = resolveGroup(address);
    }
    return use(group, () => address.isCurrent() && isGroupActive(group));
  };

  const waitForAdmission = (activity: ConversationSurfaceRuntime["activity"]) => new Promise<NonNullable<ReturnType<typeof activity.beginRetirementAdmission>>>((resolve) => {
    const attempt = () => {
      const lease = activity.beginRetirementAdmission();
      if (!lease) return;
      unsubscribe();
      resolve(lease);
    };
    const unsubscribe = activity.onIdle(attempt);
    attempt();
  });
  const waitForLoopTransition = (loop: ConversationLoop) => new Promise<void>((resolve) => {
    const settled = () => {
      if (loop.isSessionTransitioning?.()) return;
      unsubscribe();
      resolve();
    };
    const unsubscribe = loop.onSessionTransitionSettled?.(settled) ?? (() => undefined);
    settled();
  });

  /** The core finds a group by its address; a group retired on the way is closed. */
  const groupAt = (address: CoreTurnLoop): ChatGroupContext => {
    const group = chatGroupRuntimes(lifecycle?.active()).find((candidate) => candidate.address === address);
    if (!group) throw new ChatGroupAddressError("chat-group-closed");
    return group;
  };

  // Session reads and edits: the handler checks the sender and names the group, `run` is the core's part.
  const sessionCommands = new Map<string, (args: JsonObject) => unknown>();
  const invokeSession = loopbackRequest("main", "app/invoke", async ({ commandId, args }) => {
    const run = sessionCommands.get(commandId);
    if (!run) throw new Error("Unknown chat command");
    return wireObject({ reply: await run(args) });
  });
  const sessionCommand = <A extends object, R>(commandId: string, run: (args: A) => R) => {
    sessionCommands.set(commandId, args => run(args as A));
    return async (args: A) =>
      ((await invokeSession({ deadlineMs: TURN_DEADLINE_MS, commandId, args: wireObject(args) })) as { reply: Awaited<R> }).reply;
  };
  const groupCommand = <A extends object, R>(commandId: string, run: (group: ChatGroupContext, args: A) => R) => {
    const send = sessionCommand(commandId, ({ loop, args }: { loop: CoreTurnLoop; args: A }) => run(groupAt(loop), args));
    return (group: ChatGroupContext, args: A) => send({ loop: group.address, args });
  };

  const commandInput = desktopCalls.request("main", "turn/input", ({ loop, command, keyboard, typedAfar }) => {
    const group = groupAt(loop);
    const { inputQueue } = group;
    if (!inputQueue) throw new ChatGroupAddressError("chat-group-closed");
    const intent = receiveUserKeyboardIntent(keyboard, keyboardTextOfCommand(command));
    const environment = typedAfar === true ? environmentOf(group) : undefined;
    const remote = environment && remoteControllerAuthorityFor(environment.remoteUser);
    const ownWindow = environment && isRemoteConnection(remote)
      ? () => environmentOf(group) === environment && !environment.ended.aborted && isRemoteControllerAuthorityCurrent(remote)
      : undefined;
    return { reply: wireObject(inputQueue.command(command, true, intent, intent !== undefined || ownWindow !== undefined, ownWindow)) };
  });
  ipcMain.handle(CHANNELS.chat.queueInput, async (event, command: unknown, chatGroupId: unknown, keyboard?: unknown) => {
    if (!admitHostRendererSender(event, CHANNELS.chat.queueInput)) return UNAUTHORIZED_FRAME;
    const afar = remoteEnvironmentOf(event.sender) !== undefined;
    const keyboardSurface = keyboard === true && !afar ? captureKeyboardSurface(event.sender) : undefined;
    if (keyboardSurface === null && !queueRowOnly(command)) return INPUT_ATTESTATION_REFUSED;
    const address = captureGroupAddress(event, chatGroupId, CHANNELS.chat.queueInput);
    const group = resolveGroup(address);
    if (contentsOf(group) !== address.sender) return UNAUTHORIZED_FRAME;
    if (!group.record && primaryInputDocument !== address.document) {
      group.inputQueue?.retire();
      group.inputQueue = undefined;
      primaryInputDocument = address.document;
    }
    group.inputQueue ??= bindGroupInput(group);
    const keyboardUse = keyboardSurface ? { gesture: USER_GESTURE, surface: keyboardSurface } : undefined;
    return (await sendWithKeyboardProof(keyboardUse, keyboardTextOfCommand(command), proof => commandInput({
      deadlineMs: TURN_DEADLINE_MS, loop: group.address, command: wireObject(command as object), ...(proof && { keyboard: proof }),
      ...(afar && keyboard === true && { typedAfar: true }),
    }))).reply;
  });

  /** Belongs to the conversation, not to its tile: what waits in it moves along. */
  const bindGroupInput = (group: ChatGroupContext): ConversationInputBinding => {
    const { loop, surfaceRuntime: { activity } } = group;
    const readiness = observeQueueReadiness(loop, group.deps, () => binding.reconcile());
    const binding = new ConversationInputBinding(() => loop.getSessionEpoch(), {
      allowDraftAfterStop: true,
      getSessionId: () => loop.getSessionId(),
      isCurrent: () => isGroupActive(group) && contentsOf(group) !== undefined && (group.record !== undefined || primaryInputDocument?.aborted === false),
      isHeld: () => {
        const sessionId = loop.getSessionId();
        return deps.approvalGate?.hasConversationInputHold(surfaceForContents(contentsOf(group)), candidate => candidate === sessionId
          || deps.getSubAgentRunner?.()?.resolveOriginSessionId(candidate) === sessionId) ?? false;
      },
      isReady: readiness.isReady,
      isResetting: () => group.resetting === true,
      isBusy: () => activity.isBusy() || loop.hasActiveTurn(),
      isTurnRunning: () => activity.activeTurn() !== null || loop.hasActiveTurn(),
      send: (claim, admission, finish, keyboardIntent, sendFromPage) => {
        if (activity.isBusy() || loop.hasActiveTurn()) return false;
        const trackStreamTurn: ChatSendContext["trackStreamTurn"] = factory => activity.trackTurn(async signal => {
          try {
            const receipt = await factory(signal);
            finish(receipt);
            return receipt;
          } catch (error) {
            finish(error);
            throw error;
          }
        });
        if (sendFromPage) {
          void sendFromPage(claim.rows[0].text, { queueAdmission: admission, trackStreamTurn }).then(finish, finish);
          return true;
        }
        const source = queueAppSource(claim.rows);
        const text = formatQueueInject(claim.rows);
        const result = sendInChat(group, {
          input: source === undefined ? text : formatAppMessageEnvelope(text, source),
          ...(source === undefined ? {} : { inputOrigin: "app-emitted" as const }),
          sendRequestId: claim.requestId,
        }, {
          ...(keyboardIntent ? { keyboardIntent } : {}),
          queueAdmission: source === undefined || admission.displayText === undefined ? admission : {
            ...admission, displayText: formatAppMessageEnvelope(admission.displayText, source),
          },
          trackStreamTurn,
        });
        if (!result) return false;
        // Parse refusals can return before acquiring the activity lease.
        void result.then(finish, finish);
        return true;
      },
      stop: () => { void interruptActiveTurn(group); },
      steer: createConversationInputSteerer(loop, activity.activeTurn,
        (input, target) => target === "display" ? redactOutgoingDisplayText(settingsService, input)
          : sanitizeOutgoingInput(settingsService, group.buildSink(), input), () => binding.reconcile()),
      publish: desktopTurnQueue(group.address, state => {
        chatFrames.flush();
        sendToWebContents(contentsOf(group), CHANNELS.chat.queueUpdated, { ...state, chatGroupId: group.place?.tileId }, log);
      }),
    });
    binding.observe(
      readiness.dispose,
      activity.onTurnAcquired(binding.publish),
      activity.onAdmissionOpen(binding.reconcile),
      activity.onTurnOutcome(result => binding.observeOutcome(result)),
    );
    const offHold = deps.approvalGate?.onConversationInputHoldChanged?.(binding.reconcile);
    const offActivation = loop.onTurnActivated?.(binding.reconcile);
    const offModel = loop.onModelPickChanged?.(() => {
      chatFrames.flush();
      sendToWebContents(contentsOf(group), CHANNELS.chat.conversationModelChanged, { chatGroupId: group.place?.tileId }, log);
    });
    if (offModel) binding.observe(offModel);
    if (offHold) binding.observe(offHold);
    if (offActivation) binding.observe(offActivation);
    readiness.probe();
    return binding;
  };

  // Abort and await stopped work; interruption reasons name the host action.
  const quiesce = async (
    context: ChatGroupContext,
    reason: string,
    capturedOwner?: Promise<unknown> | null,
  ): Promise<void> => {
    context.surfaceRuntime.activity.abortActiveTurn(new Error(reason));
    context.loop.abortCurrentTurn(new Error(reason));
    const active = capturedOwner === undefined
      ? context.surfaceRuntime.activity.activeTurn() ?? context.surfaceRuntime.activity.activeMutation()
      : capturedOwner;
    if (!active) return;
    try {
      await active;
    } catch {
    }
  };

  // Build the primary group before exposing channels so injected runtimes are ready.
  const mainGroup = chatGroupContext(HOME_PLACE);
  /** A tile of a paired computer learns whether its conversation waits for a card that is answered at this one. */
  const tellWaiting = (group: ChatGroupContext, always = false): void => {
    if (!environmentOf(group)) return;
    const sessionId = group.loop.getSessionId();
    const waiting = deps.approvalGate?.waitsAtThisComputer?.((candidate) => candidate === sessionId
      || deps.getSubAgentRunner?.()?.resolveOriginSessionId(candidate) === sessionId) ?? false;
    if (!always && waiting === (group.waitsHere ?? false)) return;
    group.waitsHere = waiting;
    chatFrames.flush();
    sendToWebContents(contentsOf(group), CHANNELS.chat.waitsAtComputer, { chatGroupId: group.place?.tileId, waiting }, log);
  };
  deps.approvalGate?.onConversationInputHoldChanged?.(() => {
    for (const group of chatGroupRuntimes(lifecycle?.active())) tellWaiting(group);
  });
  registerTranscriptHandlers((event, id, channel) => {
    const address = captureGroupAddress(event, id, channel);
    const { document, label, sender } = address;
    const lookup = () => {
      const group = groupInTile({ document, id, label });
      return group && isGroupActive(group) ? group : undefined;
    };
    const group = lookup();
    const window = mainWindowForContents(sender);
    if (!group || !window || contentsOf(group) !== sender) return;
    const current = () => address.isCurrent() && validateHostRendererSender(event) && isNativeGroupFrame(event)
      && mainWindowForContents(sender) === window && lookup() === group && contentsOf(group) === sender;
    return {
      document,
      admit: sessionId => current() && !group.loop.isSessionTransitioning() && group.loop.getSessionId() === sessionId,
    };
  });
  const conversationSurfaceRuntime = mainGroup.surfaceRuntime;
  const buildSink = mainGroup.buildSink;

  const releasePrimary = groupCommand("chat.releasePrimary", async () => {
    const admission = mainGroup.surfaceRuntime.activity.beginSessionTransitionAdmission();
    if (admission === null) throw new Error("conversation-activity:session-transition-in-progress");
    try {
      await quiesce(mainGroup, "tile closed", admission.owner);
      return await mainGroup.loop.runSessionTransition("primary-chat-group-release", async (lease) => {
        await mainGroup.loop.newConversation("main", undefined, lease);
        registerGroupApprovalOwner(mainGroup);
        await memoryManager.sessions.markMainActiveFresh();
        return { ok: true, released: true };
      });
    } finally {
      admission.release();
    }
  });
  const placeMainGroup = (place: TilePlace | undefined, document = place?.document): void => {
    chatFrames.flush();
    mainGroup.place = place;
    if (lifecycle) lifecycle.main.place = place === HOME_PLACE ? "home" : place ? asGroupPlace(place) : null;
    // What waits in its queue goes where it goes.
    if (mainGroup.inputQueue && document) primaryInputDocument = document;
  };
  /** The page that showed the main conversation is gone, or its tile was closed there: the conversation ends as in any closed tile. */
  const endMainGroupAway = async () => {
    const released = releasePrimary(mainGroup, {});
    placeMainGroup(undefined);
    return released;
  };
  // Closing a tile releases its loop and leases to prevent hidden live conversations.
  ipcMain.handle(CHANNELS.chat.groupRelease, async (e, chatGroupId?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.groupRelease)) return UNAUTHORIZED_FRAME;
    if (!isNativeGroupFrame(e)) { auditUnauthorized(CHANNELS.chat.groupRelease); return UNAUTHORIZED_FRAME; }
    if (typeof chatGroupId !== "string" || !chatGroupId.trim()) return { ok: false, error: "chat-group-required" };
    const owner = ownerOf(e.sender);
    const rendererId = chatGroupId.trim();
    const id = scopedGroupKey(owner, rendererId);
    const document = watchRendererLifetime(e.sender);
    const group = groupInTile({ document, id: rendererId, label: id });
    if (group === mainGroup) {
      // Keep the primary loop and stream subscription for resume, restore, and session-list consumers.
      if (group.place === HOME_PLACE) return releasePrimary(mainGroup, {});
      void lifecycle?.release(document, rendererId, id, "tile closed");
      return endMainGroupAway();
    }
    if (!lifecycle) throw new Error("chat-groups-unavailable");
    if (id === MAIN_CHAT_GROUP_ID) {
      // This tile opens again; the main conversation returns to it when it has no other.
      if (group?.record) await lifecycle.evict(group.record, "tile closed");
      if (!mainGroup.place) placeMainGroup(HOME_PLACE);
      return { ok: true, released: group !== undefined };
    }
    return { ok: true, released: await lifecycle.release(document, rendererId, id, "tile closed") };
  });

  /** Before the primary window's first tile begins or opens a conversation: the main one takes that tile back if it has none. */
  const bringMainGroupHome = (group: ChatGroupContext): ChatGroupContext => {
    if (mainGroup.place || !group.record || !isPrimaryGroup(group) || group.surfaceRuntime.activity.isBusy() || group.loop.hasActiveTurn()
      || group.inputQueue?.current().snapshot().rows.length) return group;
    void lifecycle?.evict(group.record, "tile taken back").catch(logRetirementError);
    placeMainGroup(HOME_PLACE);
    registerGroupApprovalOwner(mainGroup);
    return mainGroup;
  };

  /** A tile learns that the conversation in it changed: it shows the one that arrived, or names who has the one that left. */
  const tellTile = (place: TilePlace, change: Omit<ChatGroupMoved, "chatGroupId">): void => {
    sendToWebContents(groupTargetContents(place.sender ?? null), CHANNELS.chat.groupMoved, { chatGroupId: place.tileId, ...change } satisfies ChatGroupMoved, log);
  };
  /**
   * Shows a live conversation in the asking tile instead of its own. Its loop, running turn, waiting messages and cards go with it;
   * what the asking tile showed is left as when another conversation is opened in it.
   */
  const moveToTile = async (asking: ChatGroupContext, holder: ChatGroupContext, place: TilePlace, isCurrent: () => boolean): Promise<boolean> => {
    if (asking === mainGroup) {
      const left = await asking.turns.trackSessionMutation(async () => { await mainGroup.loop.newConversation("main"); return true; });
      if (!left) return false;
      if (!isCurrent() || !isGroupActive(holder) || !holder.place || asking.surfaceRuntime.activity.isBusy()) {
        tellTile(place, { sessionId: mainGroup.loop.getSessionId() });
        return false;
      }
      placeMainGroup(undefined);
    } else {
      if (!asking.record || asking.surfaceRuntime.activity.isBusy() || asking.loop.hasActiveTurn()) return false;
      void lifecycle?.evict(asking.record, "another conversation opened").catch(logRetirementError);
      asking.place = undefined;
    }
    chatFrames.flush();
    const from = holder.place;
    if (!from) throw new Error("A shown conversation has no tile");
    if (holder.record) {
      lifecycle?.move(holder.record, asGroupPlace(place));
      holder.place = place;
    } else placeMainGroup(place.label === MAIN_CHAT_GROUP_ID ? HOME_PLACE : place, place.document);
    const sessionId = holder.loop.getSessionId();
    tellTile(place, { sessionId });
    tellTile(from, { sessionId, movedTo: { computer: environmentOf(holder)?.name ?? null } });
    broadcastToAppWindows(deps, CHANNELS.chat.sessionsChanged);
    registerGroupApprovalOwner(holder);
    deps.approvalGate?.refreshRecipients?.();
    if (isPrimaryGroup(holder) && holder.loop.getSessionKind() === "main") await memoryManager.sessions.markMainActiveResume(sessionId);
    return true;
  };

  const { handleCall } = createCoreChannels();
  const customCommands = groupCommand("chat.listCustomCommands", async ({ loop }) => {
    const { listCustomCommands } = await import("../../core/custom-commands.js");
    return { commands: await listCustomCommands(loop.getSessionProjectContext().projectRoot) };
  });
  // Commands read disk; validate the sender and derive the project from the tile session.
  ipcMain.handle(CHANNELS.chat.listCustomCommands, async (e, chatGroupId?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.listCustomCommands)) return UNAUTHORIZED_FRAME;
    return customCommands(groupOf(e, chatGroupId, CHANNELS.chat.listCustomCommands), {});
  });
  handleCall(CHANNELS.llm.getModelCatalog, [], async (): Promise<ModelCatalogIpcResult> => {
    try {
      const catalog = activeModelCatalog();
      return { ok: true, catalog, refreshPolicy: await readModelCatalogRefreshPolicy(getAdminPolicyPath()) };
    } catch (error) {
      // A missing boot catalog is a startup-order defect; log it and return a stable refusal.
      log.error({ err: error }, "model catalog requested before main installed one");
      return { ok: false, error: "catalog-unavailable" };
    }
  });

  const mainTurns = mainGroup.turns;

  // Opt-in parent wake never changes sessions; racing navigation leaves the durable mailbox for later.
  type WakeAwareRunner = {
    setParentWakeHandler?: (handler: (parentSessionId: string) => Promise<void>) => void;
  };
  const wakeAwareRunner = deps.getSubAgentRunner?.() as WakeAwareRunner | undefined;
  if (typeof wakeAwareRunner?.setParentWakeHandler === "function") {
    wakeAwareRunner.setParentWakeHandler(async (parentSessionId) => {
      // A child result may arrive before lease release; capture and await that lease once before revalidation.
      const leaseAtRequest = conversationSurfaceRuntime.activity.activeTurn()
        ?? conversationSurfaceRuntime.activity.activeMutation();
      if (leaseAtRequest !== null) {
        try {
          await leaseAtRequest;
        } catch {
          // Interrupted work still releases its lease; the mailbox remains available for revalidation.
        }
      }

      if (
        conversationLoop.getSessionKind() !== "main"
        || conversationLoop.getSessionId() !== parentSessionId
        || conversationSurfaceRuntime.activity.isBusy()
        || conversationLoop.hasActiveTurn()
      ) {
        return;
      }

      const streamId = mainTurns.allocateStreamId();
      const sink = buildSink(streamId);
      await mainTurns.trackStreamTurn(async (abortSignal) => {
        // Publish the turn lease before mailbox snapshot so concurrent sends or mutations cannot switch the loop.
        const mailboxTurn = await prepareParentMailboxTurn(deps);
        if (
          !mailboxTurn
          || mailboxTurn.parentSessionId !== parentSessionId
          || conversationLoop.getSessionId() !== parentSessionId
          || conversationLoop.hasActiveTurn()
        ) {
          return { text: "", toolCalls: [], route: "default", stopReason: "blocked" };
        }
        const completion = deferTurnCompletion(sink);
        completion.publishAfterTurnSettles(conversationSurfaceRuntime.activity.onTurnSettled);
        const result = await runStreamedTurn(
          conversationLoop,
          mailboxTurn.initialGuidance,
          completion.sink,
          {
            settingsService,
            inputOrigin: "agent-message",
            abortSignal,
            approvalReasonPrefix: mailboxTurn.approvalReasonPrefix,
            reportsOnlyFileReads: mailboxTurn.reportsOnlyFileReads,
            displayText: mailboxTurn.displayText,
            hostInjectionId: mailboxTurn.hostInjectionId,
            subAgentReport: mailboxTurn.childTitle === undefined
              ? {}
              : { title: mailboxTurn.childTitle },
          },
        ).catch(async (error: unknown) => {
          // A turn that threw may still have kept the row carrying the reports.
          await acknowledgeParentMailboxAfterTurn(deps, mailboxTurn, null);
          throw error;
        });
        if (conversationLoop.getSessionId() !== parentSessionId) return result;
        await acknowledgeParentMailboxAfterTurn(deps, mailboxTurn, result);
        await markMainActiveAfterTurn(deps, mailboxTurn.initialGuidance, "agent-message");
        return result;
      });
    });
  }
  // The semantic timeline owns chat frames; renderer delivery uses its compatibility projection.
  const interruptActiveTurn = async (group: ChatGroupContext): Promise<void> => {
    group.surfaceRuntime.activity.abortActiveTurn();
    group.loop.abortCurrentTurn();
    const activeStreamTurn = group.surfaceRuntime.activity.activeTurn();
    if (activeStreamTurn) {
      try {
        await activeStreamTurn;
      } catch {
      }
    }
  };
  // A late refusal must retain the interrupted badge if the running answer was already stopped.
  const flagInterruptedRefusal = (result: unknown): unknown => {
    if (result === null || typeof result !== "object") return result;
    const { ok, error } = result as { ok?: unknown; error?: unknown };
    if (ok === true || typeof error !== "string") return result;
    return { ...result, interrupted: true };
  };
  const isInterruptSend = (payload: unknown): boolean =>
    typeof payload === "object" && payload !== null
    && (payload as { interrupt?: unknown }).interrupt === true;

  const sendMessage = async (
    group: ChatGroupContext,
    { payload: { input, expectedSessionId, sendRequestId }, interrupt, ownerInput, typedAfar }: Extract<CoreTurnRequest, { kind: "send" }>,
    payload: object,
    keyboardIntent: VerifiedUserKeyboardIntent | undefined,
  ) => {
    const { activity } = group.surfaceRuntime;
    // Abort inside the interrupt send so a separate round-trip cannot expire keyboard activation.
    let admission: ReturnType<typeof activity.beginTurnHandoff> = null;
    let interrupted = false;
    try {
      if (interrupt) {
        if (expectedSessionId !== undefined && expectedSessionId !== group.loop.getSessionId()) {
          return { ok: false, error: "session-mismatch" };
        }
        // Main asks to take over only for the user's own send, or for an app message they pressed.
        if (interrupt === "take-over") {
          admission = activity.beginTurnHandoff();
          if (!admission) return { error: STREAMING_ACTIVE };
          await interruptActiveTurn(group);
          interrupted = true;
        }
      }
      const environment = environmentOf(group);
      const send = () => group.commandPort.execute(environment?.remoteUser ?? DESKTOP_CONVERSATION_ACTOR, {
        kind: "message.send", payload, keyboardIntent, ...(typedAfar && { typedAfar }),
        ...(environment && { until: environment.ended, tile: { ...(expectedSessionId !== undefined && { expectedSessionId }), ...(sendRequestId !== undefined && { sendRequestId }) } }),
      });
      const start = () => ownerInput ? runWithSkillMemoryOwnerInput(input as string, send) : send();
      const result = await (admission ? admission.handoff(start) : start());
      return interrupted ? flagInterruptedRefusal(result) : result;
    } catch (error) {
      if (error instanceof Error && error.message === STREAMING_ACTIVE) {
        return { error: STREAMING_ACTIVE, ...(interrupted ? { interrupted: true } : {}) };
      }
      throw error;
    } finally {
      admission?.release();
    }
  };

  ipcMain.handle(CHANNELS.chat.send, async (e, payload: unknown, chatGroupId?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.send)) return UNAUTHORIZED_FRAME;
    const admitted = parseChatSendPayload(payload);
    if (!admitted.ok) return admitted;
    if (unreadSettingsPath() !== undefined) return { ok: false, error: "settings-not-read" };
    const interrupt = isInterruptSend(payload);
    const typed = hasUserKeyboardIntent(admitted.payload);
    const remoteUser = remoteEnvironmentOf(e.sender)?.remoteUser;
    const keyboard = typed && !remoteUser;
    const appInterrupt = interrupt && !remoteUser && admitted.payload.inputOrigin === "app-emitted" && admitted.payload.userActivation === true;
    const keyboardSurface = keyboard || appInterrupt ? captureKeyboardSurface(e.sender) : undefined;
    if (keyboardSurface === null) return INPUT_ATTESTATION_REFUSED;
    const group = groupOf(e, chatGroupId, CHANNELS.chat.send);
    const claimed = (payload as { skillMemoryOwnerInput?: unknown }).skillMemoryOwnerInput === true;
    const ownerInput = claimed && !remoteUser && admitted.payload.inputOrigin === "user-keyboard"
      && isAttendedSkillMemoryOwner(e) && securitySettingsGestures.consume(e.sender, {
        channel: CHANNELS.chat.send, payload: admitted.payload.input,
      }) !== null;
    return sendWithAttachments(e.sender.id, group.address, payload as object, (sent, attachments) => requestTurn(group, {
      kind: "send", payload: sent, ownerInput, ...(typed && remoteUser && { typedAfar: true }),
      ...(interrupt ? { interrupt: keyboardSurface || (typed && remoteUser) ? "take-over" : "check-session" } : {}),
    }, keyboard && keyboardSurface ? { gesture: admitted.payload, surface: keyboardSurface } : undefined, attachments));
  });

  ipcMain.handle(CHANNELS.chat.sendRoutineRequest, async (e, input: unknown, userActivation: unknown, chatGroupId?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.sendRoutineRequest)) return UNAUTHORIZED_FRAME;
    if (typeof input !== "string" || !input.trim() || input.length > 1000 || userActivation !== true) {
      return { ok: false, error: "invalid-content" };
    }
    const keyboardSurface = captureKeyboardSurface(e.sender);
    if (!keyboardSurface) return INPUT_ATTESTATION_REFUSED;
    const group = groupOf(e, chatGroupId, CHANNELS.chat.sendRoutineRequest);
    return requestTurn(group, { kind: "routine", input }, { gesture: USER_GESTURE, surface: keyboardSurface });
  });

  // Guide input queues for the next assistant-round boundary without interrupting the turn.
  ipcMain.handle(CHANNELS.chat.guide, async (e, input: string, chatGroupId?: unknown, intent?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.guide)) return UNAUTHORIZED_FRAME;
    const keyboard = hasUserKeyboardIntent(intent);
    const keyboardSurface = keyboard ? captureKeyboardSurface(e.sender) : undefined;
    if (keyboardSurface === null) return INPUT_ATTESTATION_REFUSED;
    const group = groupOf(e, chatGroupId, CHANNELS.chat.guide);
    if (typeof input !== "string" || input.trim().length === 0) {
      return { ok: false, error: "empty-text" };
    }
    try {
      if (parseFileMentionReferences(input).length > 0) return { ok: false, error: "file-reference-while-running" };
    } catch {
      return { ok: false, error: "file-reference-invalid" };
    }
    const appIntent = intent && typeof intent === "object" && "inputOrigin" in intent && intent.inputOrigin === "app-emitted";
    const appSource = appIntent && "appSource" in intent ? intent.appSource : undefined;
    if (appIntent && (typeof appSource !== "string" || !isAppMessageOrigin(appSource))) return { ok: false, error: "invalid-content" };
    // App guidance is enveloped at the host boundary and can never claim keyboard authority.
    const outgoing = typeof appSource === "string" ? formatAppMessageEnvelope(input, appSource) : input;
    const keyboardUse = keyboardSurface && !appIntent ? { gesture: intent, surface: keyboardSurface } : undefined;
    const typedAddresses = parseTypedAddresses((intent as { typedAddresses?: unknown } | undefined)?.typedAddresses);
    const { outcome } = await sendWithKeyboardProof(keyboardUse, outgoing, proof => steerTurn({
      deadlineMs: TURN_DEADLINE_MS, loop: group.address, guidance: outgoing, ...(typedAddresses.length > 0 && { typedAddresses }), ...(proof && { keyboard: proof }),
    }));
    return outcome === "queued" ? { ok: true } : { ok: false, error: outcome };
  });

  const steerTurn = desktopCalls.request("main", "turn/steer", ({ loop: address, guidance, keyboard, typedAddresses }) => {
    const { loop, buildSink } = groupAt(address);
    const typed = receiveUserKeyboardIntent(keyboard, guidance) !== undefined;
    const effective = sanitizeOutgoingInput(settingsService, buildSink(), guidance);
    // Only a guide carrying the composer gesture's consumed keyboard intent is the user's own words; anything else (a queue flush, a
    // replayed or forged call) is queued as another principal's, which ends host terminal typing for the rest of the turn.
    const outcome = typed && !parseStagedEnvelope(effective) ? loop.queueUserGuidance(effective, ...(typedAddresses ? [{ typedAddresses }] : [])) : loop.queueGuidance(effective);
    // Audit guide acceptance as a mutation, recording metadata without user text.
    if (outcome === "queued") logPermissionEvent("chat_utterance_queued", { sessionId: permissionLogId(loop.getSessionId(), "session") });
    return { outcome };
  });

  ipcMain.handle(CHANNELS.chat.abort, async (e, chatGroupId?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.abort)) return UNAUTHORIZED_FRAME;
    await cancelTurn({ deadlineMs: TURN_DEADLINE_MS, loop: groupOf(e, chatGroupId, CHANNELS.chat.abort).address });
    return { ok: true };
  });

  const cancelTurn = desktopCalls.request("main", "turn/cancel", async ({ loop }) => {
    const group = groupAt(loop);
    group.inputQueue?.pauseForStop();
    await stopTurnAndGoal(deps.sessionGoalStore, group.loop.getSessionId(), group.surfaceRuntime.activity, () => {
      group.loop.cancelSuggestedReplies?.();
      group.surfaceRuntime.activity.abortActiveTurn();
      return true;
    }, () => interruptActiveTurn(group));
    return null;
  });

  const listShells = groupCommand("chat.listShellTasks", ({ loop }, { expected, output }: { expected: unknown; output: string | null }) => {
    const sessionId = loop.getSessionId();
    return sessionId === expected ? listShellTasks(sessionId, output) : [];
  });
  ipcMain.handle(CHANNELS.chat.listShellTasks, (e, chatGroupId: unknown, expectedSessionId: unknown, outputFor: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.listShellTasks)) return [];
    return listShells(groupOf(e, chatGroupId, CHANNELS.chat.listShellTasks), { expected: expectedSessionId, output: shellTaskOutputTarget(outputFor) });
  });

  const controlShell = groupCommand("chat.controlShellTask", (
    { loop }, { expected, action, shellId }: { expected: unknown; action: "background" | "stop"; shellId?: string },
  ) => {
    const sessionId = loop.getSessionId();
    if (sessionId !== expected) return { ok: false, error: "session-changed" };
    const result = controlShellTask(sessionId, action, shellId);
    logPermissionEvent("shell_task_control", { sessionId: permissionLogId(sessionId, "session"), action: permissionLogId(action), ok: result.ok });
    return result;
  });
  ipcMain.handle(CHANNELS.chat.controlShellTask, (e, chatGroupId: unknown, expectedSessionId: unknown, action: unknown, shellId?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.controlShellTask)) return UNAUTHORIZED_FRAME;
    if ((action !== "background" && action !== "stop") ||
        (shellId !== undefined && (typeof shellId !== "string" || shellId.length === 0 || shellId.length > 128))) {
      return { ok: false, error: "invalid-shell-action" };
    }
    return controlShell(groupOf(e, chatGroupId, CHANNELS.chat.controlShellTask), { expected: expectedSessionId, action, shellId: shellId as string | undefined });
  });

  const listAllShells = sessionCommand("chat.listAllShellTasks", ({ output }: { output: string | null }) => {
    const titles = new Map<string, string | undefined>();
    return listAllShellTasks(output).map((task) => {
      if (!titles.has(task.sessionId)) {
        const metadata = metadataIfReadable(memoryManager.sessions.readSessionMetadataStrict(task.sessionId));
        const title = metadata?.title;
        titles.set(task.sessionId, title === undefined ? undefined : redactTerminalText(title, 256));
      }
      return { ...task, conversationTitle: titles.get(task.sessionId) };
    });
  });
  ipcMain.handle(CHANNELS.chat.listAllShellTasks, (event, outputFor: unknown) => {
    if (!admitHostRendererSender(event, CHANNELS.chat.listAllShellTasks)) return [];
    return listAllShells({ output: shellTaskOutputTarget(outputFor) });
  });

  const stopShells = sessionCommand("chat.stopShellTasks", ({ sessionId, shellId }: { sessionId?: string; shellId?: string }) => {
    if (sessionId !== undefined && shellId !== undefined) {
      const result = controlShellTask(sessionId, "stop", shellId);
      logPermissionEvent("shell_task_control", { sessionId: permissionLogId(sessionId, result.ok ? "session" : "token"), action: "stop", ok: result.ok });
      return result;
    }
    stopAllShellTasks(sessionId);
    logPermissionEvent("shell_task_control", { action: "stop-all", ok: true });
    return { ok: true };
  });
  ipcMain.handle(CHANNELS.chat.stopShellTasks, (event, target: unknown) => {
    if (!admitHostRendererSender(event, CHANNELS.chat.stopShellTasks)) return UNAUTHORIZED_FRAME;
    if (target === "all") return stopShells({});
    const { sessionId, shellId } = (target ?? {}) as { sessionId?: unknown; shellId?: unknown };
    const valid = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 128;
    if (!valid(sessionId) || (shellId !== undefined && !valid(shellId))) return { ok: false, error: "invalid-shell-action" };
    return stopShells({ sessionId, shellId });
  });

  const startThread = loopbackRequest("main", "thread/start", async ({ loop, options }) => {
    const group = groupAt(loop);
    const { projectRoot, projectName, preserveResumeTarget, keepsPickedModel } = options as unknown as ReturnType<typeof resolveChatNewProjectPayload> & Required<ChatNewOptions>;
    const conversationLoop = group.loop;
    const mutation = group.turns.trackSessionMutation(async () => {
      const resolved = resolveAuthorizedWorkspaceProject(projectRoot, projectName);
      if (!resolved.authorized || !resolved.project) return PROJECT_NOT_ALLOWED;
      if (group.inputQueue?.current().snapshot().rows.length) return { ok: false as const, error: "queue-not-empty" as const };
      const { project } = resolved;
      const picked = keepsPickedModel && conversationLoop.modelPick?.pinned && conversationLoop.getHistory().length === 0
        ? { route: conversationLoop.nextConversationRoute } : undefined;
      // Keep queue admission closed while the outgoing session is settling.
      group.resetting = true;
      try {
        await conversationLoop.newConversation("main", project);
        registerGroupApprovalOwner(group);
        // Persist project identity only for explicit selections; default-directory access is not a project label.
        if (!project.isDefault && (project.projectRoot || project.projectName)) {
          await memoryManager.sessions.saveSessionMetadata(conversationLoop.getSessionId(), {
            sessionKind: "main",
            ...(conversationLoop.sessionToolHelp ? { toolHelp: conversationLoop.sessionToolHelp } : {}),
            ...(project.projectRoot ? { projectRoot: project.projectRoot } : {}),
            ...(project.projectName ? { projectName: project.projectName } : {}),
          });
        }
        if (picked) await conversationLoop.setConversationRoute(picked.route);
        if (isPrimaryGroup(group) && !preserveResumeTarget) await memoryManager.sessions.markMainActiveFresh();
        return { ok: true as const };
      } finally {
        group.resetting = false;
      }
    });
    return { reply: wireObject(await (mutation ?? { ok: false as const, error: STREAMING_ACTIVE })) };
  });
  ipcMain.handle(CHANNELS.chat.new, async (e, rawProject?: unknown, chatGroupId?: unknown, options?: unknown): Promise<ChatNewReply> => {
    if (!admitHostRendererSender(e, CHANNELS.chat.new)) return UNAUTHORIZED_FRAME;
    if (!isNativeGroupFrame(e)) {
      auditUnauthorized(CHANNELS.chat.new);
      throw new Error("unauthorized-frame");
    }
    if (options !== undefined && (!options || typeof options !== "object")) return { ok: false as const, error: "invalid-chat-new-options" };
    const { preserveResumeTarget = false, keepsPickedModel = false } = (options ?? {}) as Record<keyof ChatNewOptions, unknown>;
    if (typeof preserveResumeTarget !== "boolean" || typeof keepsPickedModel !== "boolean") return { ok: false as const, error: "invalid-chat-new-options" };
    const parsed = resolveChatNewProjectPayload(rawProject, defaultWorkspaceProject().projectRoot);
    try {
      return await allocatingGroup(e, chatGroupId, CHANNELS.chat.new, async (group) => (await startThread({
        deadlineMs: TURN_DEADLINE_MS, loop: bringMainGroupHome(group).address, options: wireObject({ ...parsed, preserveResumeTarget, keepsPickedModel }),
      })).reply as unknown as ChatNewReply);
    } catch (error) {
      if (error instanceof ChatGroupAddressError) return { ok: false as const, error: error.code };
      throw error;
    }
  });
  const listThreads = loopbackRequest("main", "thread/list", async ({ options }) => ({ reply: wireObject(await handleChatSessions(deps, options)) }));
  ipcMain.handle(CHANNELS.chat.sessions, async (e, opts?: Partial<Record<keyof SessionListQuery, unknown>>) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.sessions)) return { current: "", sessions: [] };
    return (await listThreads({ deadlineMs: TURN_DEADLINE_MS, options: wireObject(opts ?? {}) })).reply;
  });

  const compact = groupCommand("chat.compact", (group, { focus }: { focus?: string }) => {
    // Wire compact callbacks for slash-triggered compaction too; no stream id exists outside a turn.
    const mutation = group.turns.trackSessionMutation(async () => {
      const sink = group.buildSink();
      return group.loop.manualCompact({
        ...(focus && focus.trim().length > 0 ? { focus: focus.trim() } : {}),
        onCompactStarted: ({ triggerSource, estimatedBefore, preflight }) =>
          sink({
            kind: "compaction.started",
            triggerSource,
            estimatedBefore,
            preflight,
          }),
        onCompactOccurred: ({ removedMessages, freedTokens, estimatedAfter, trigger, summary, compactNum, compactStatus, summaryCounts, truncatedDir }) =>
          sink({
            kind: "compaction.completed",
            removedMessages,
            freedTokens,
            estimatedAfter,
            ...(trigger !== undefined ? { trigger } : {}),
            ...(compactNum !== undefined ? { compactNum } : {}),
            ...(summaryCounts !== undefined ? { summaryCounts } : {}),
            ...(compactStatus !== undefined ? { compactStatus } : {}),
            ownerDetail: {
              ...(summary === undefined ? {} : { summary }),
              ...(truncatedDir === undefined ? {} : { truncatedDir }),
            },
          }),
      });
    });
    return mutation ?? { error: STREAMING_ACTIVE };
  });
  ipcMain.handle(CHANNELS.chat.compact, (e, chatGroupId?: unknown, focus?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.compact)) return UNAUTHORIZED_FRAME;
    if (focus !== undefined && typeof focus !== "string") throw new Error("invalid compact focus");
    return compact(groupOf(e, chatGroupId, CHANNELS.chat.compact), { focus });
  });

  const openThread = loopbackRequest("main", "thread/open", async ({ loop, threadId: sessionId }) => {
    const group = groupAt(loop);
    const conversationLoop = group.loop;
    // Name the holding tile so the renderer can reveal a folded conversation.
    const holder = groupHolding(sessionId);
    if (holder && holder !== group) {
      return { reply: wireObject({
        ok: false, compacted: false, compactedAt: null, removedMessageCount: 0,
        error: SESSION_OPEN_IN_OTHER_GROUP, holder: isGroupActive(holder) ? holder.address : undefined,
      }) };
    }
    const mutation = group.turns.trackSessionMutation(async () => {
      const result = await openForPerson(memoryManager.sessions, sessionId, () => conversationLoop.resetAndResume(sessionId))
        .then(({ opened, ...copy }) => ({ ...opened, ...copy }), (error: unknown) => {
          if (!(error instanceof SessionMetadataUnreadableError)) throw error;
          return { ok: false, compacted: false, compactedAt: null, removedMessageCount: 0, error: error.code };
        });
      if (result.ok) registerGroupApprovalOwner(group);
      if (result.ok && conversationLoop.getSessionKind() === "main" && isPrimaryGroup(group)) {
        await memoryManager.sessions.markMainActiveResume(sessionId).catch((err: unknown) => {
          log.warn("session-resume markMainActiveResume failed: %s", (err as Error).message);
        });
      }
      return result;
    });
    return { reply: wireObject(await (mutation ?? {
      ok: false,
      compacted: false,
      compactedAt: null,
      removedMessageCount: 0,
      error: STREAMING_ACTIVE,
    })) };
  });
  ipcMain.handle(CHANNELS.chat.sessionResume, async (e, sessionId: string, chatGroupId?: unknown, options?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.sessionResume)) return UNAUTHORIZED_FRAME;
    const refusal = { ok: false, compacted: false, compactedAt: null, removedMessageCount: 0 };
    if (!isValidSessionId(sessionId)) return refusal;
    const address = captureGroupAddress(e, chatGroupId, CHANNELS.chat.sessionResume);
    const group = resolveGroup(address);
    const holder = groupHolding(sessionId);
    if (holder && holder !== group) {
      const from = environmentOf(holder);
      const to = remoteEnvironmentOf(e.sender);
      const samePage = contentsOf(holder) === e.sender && (holder.place === HOME_PLACE || holder.place?.document === address.document);
      const take = (options !== null && typeof options === "object" && "take" in options && options.take === true) || (to !== undefined && !samePage);
      const place: TilePlace = { tileId: address.id, label: address.label, document: address.document, sender: ownerOf(e.sender) ?? undefined };
      if (take && (from || to || samePage) && isGroupActive(holder) && !holder.loop.isSessionTransitioning?.()) {
        return await moveToTile(group, holder, place, address.isCurrent) ? { ...refusal, ok: true, moved: true } : { ...refusal, error: STREAMING_ACTIVE };
      }
      return {
        ...refusal, error: SESSION_OPEN_IN_OTHER_GROUP,
        // Name the holding tile only to the page that shows it, and a paired computer to the person at this one.
        ...(samePage && holder.place ? { holderChatGroupId: holder.place.tileId } : {}),
        ...(from && !samePage ? { heldBy: from.name } : {}),
      };
    }
    const opening = holder ? group : bringMainGroupHome(group);
    const { holder: _holder, ...reply } = (await openThread({
      deadlineMs: TURN_DEADLINE_MS, loop: opening.address, threadId: sessionId,
    })).reply as JsonObject & { holder?: CoreTurnLoop };
    if (!reply.ok && opening !== group && group.place) tellTile(group.place, { sessionId: opening.loop.getSessionId() });
    return reply;
  });
  // The live conversation of a loop, or a saved one by its id.
  const readThread = loopbackRequest("main", "thread/read", ({ loop, threadId, before }) => {
    const sessions = memoryManager.sessions;
    const owner = sessions.turnOwnerSignal;
    if (threadId !== undefined) {
      const read = () => ({ reply: wireObject(handleChatSessionHistory(deps, threadId, before)) });
      if (!owner || !isValidSessionId(threadId)) return read();
      return sessions.readAfterPublication(threadId, () => {
        owner.throwIfAborted();
        return read();
      });
    }
    if (loop === undefined) throw new Error("Missing thread");
    const group = groupAt(loop);
    const read = () => ({ reply: wireObject(handleChatGetHistory(group.deps, group.surfaceRuntime)) });
    if (!owner) return read();
    const session = group.loop.getSessionId();
    const epoch = group.loop.sessionEpoch;
    return sessions.readAfterPublication(session, () => {
      owner.throwIfAborted();
      if (groupAt(loop) !== group || group.loop.sessionEpoch !== epoch || group.loop.getSessionId() !== session) {
        throw new ChatGroupAddressError("chat-group-closed");
      }
      return read();
    });
  });
  ipcMain.handle(CHANNELS.chat.getHistory, async (e, chatGroupId?: unknown): Promise<LiveChatHistoryReply> => {
    if (!admitHostRendererSender(e, CHANNELS.chat.getHistory)) return { ...UNAUTHORIZED_FRAME, ok: false };
    if (!isNativeGroupFrame(e)) { auditUnauthorized(CHANNELS.chat.getHistory); return { ...UNAUTHORIZED_FRAME, ok: false }; }
    try {
      const { history, isCurrent, group } = await allocatingGroup(e, chatGroupId, CHANNELS.chat.getHistory,
        async (group, isCurrent) => ({ group, isCurrent, history: (await readThread({ deadlineMs: TURN_DEADLINE_MS, loop: group.address })).reply as unknown as LiveChatHistory }));
      if (!isCurrent()) return { ok: false, error: "chat-group-closed" };
      // Taken last: a frame sent after this follows the answer.
      tellWaiting(group, true);
      chatFrames.flush();
      const live = history.replay ? undefined : group.liveTurn.current();
      return { ...history, ...(live && { live }) };
    } catch (error) {
      if (error instanceof ChatGroupAddressError) return { ok: false, error: error.code };
      throw error;
    }
  });

  const mainActiveState = sessionCommand("chat.mainActiveState", () => memoryManager.sessions.loadMainActiveSessionState());
  ipcMain.handle(CHANNELS.chat.mainActiveState, (e) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.mainActiveState)) return null;
    return mainActiveState({});
  });

  ipcMain.handle(CHANNELS.chat.sessionHistory, async (e, sessionId: string, before?: unknown): Promise<SavedChatHistory> => {
    if (!admitHostRendererSender(e, CHANNELS.chat.sessionHistory)) {
      // Unauthorized history replies must retain messages and ok fields expected by callers.
      return { ok: false, messages: [], error: "unauthorized-frame" as const };
    }
    if (before !== undefined && (typeof before !== "string" || before.length > 96)) return { ok: false, messages: [] };
    return (await readThread({
      deadlineMs: TURN_DEADLINE_MS, threadId: String(sessionId), ...(before === undefined ? {} : { before }),
    })).reply as unknown as SavedChatHistory;
  });

  const resendEdited = (
    group: ChatGroupContext, { messageId, text }: Extract<CoreTurnRequest, { kind: "edit" }>, intent: VerifiedUserKeyboardIntent,
  ) => {
    const conversationLoop = group.loop;
    const turn = group.turns.tryStreamTurn(async (transport) => {
      // Publish the exclusive lease before reading or truncating replay history.
      const history = conversationLoop.getHistory().getMessages() as GenericMessage[];
      const historyIndex = historyIndexOfMessageId(history, messageId);
      if (historyIndex < 0) return { ok: false, error: "message-not-found" };
      const personaPromptId = personaPromptIdFromUserMessage(history[historyIndex]);
      if (!personaPromptId.ok) return { ok: false, error: personaPromptId.error };
      let replayEntered = false;
      try {
        transport.abortSignal?.throwIfAborted();
        const personaPrompt = await resolvePersonaRolePrompt(personaPromptStore, personaPromptId.personaPromptId, conversationLoop.getSessionProjectRoot?.() ?? undefined);
        if (!personaPrompt.ok) return { ok: false, error: personaPrompt.error };
        // Resolve fresh selectors before history mutation under the same cancellable turn admission.
        const expanded = await expandFileMentionContext(conversationLoop, text, "user-keyboard", [], transport.abortSignal);
        transport.abortSignal?.throwIfAborted();
        replayEntered = true;
        const result = await group.turns.runStreamTurn(transport, intent, expanded.input, undefined, personaPrompt.rolePrompt, expanded.displayText, {
          from: historyIndex, replacesMessageId: messageId,
        });
        return { ok: true, result };
      } catch (err) {
        if (!replayEntered && transport.abortSignal?.aborted) {
          transport.sink({ kind: "turn.completed", replayState: "refused", interrupted: true });
          return { ok: true, result: { text: "", toolCalls: [], route: "default", stopReason: "interrupted" } };
        }
        throw err;
      }
    });
    return turn ?? { ok: false, error: STREAMING_ACTIVE };
  };

  ipcMain.handle(CHANNELS.chat.editResend, async (e, messageId: string, newText: string, chatGroupId?: unknown, intent?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.editResend)) return UNAUTHORIZED_FRAME;
    // Resending edited text is the user's own turn only with the click's consumed gesture intent; without one it is refused.
    const gesture = captureKeyboardGesture(intent);
    if (!gesture) return USER_KEYBOARD_REQUIRED;
    const keyboardSurface = captureKeyboardSurface(e.sender);
    if (!keyboardSurface) return INPUT_ATTESTATION_REFUSED;
    const group = groupOf(e, chatGroupId, CHANNELS.chat.editResend);
    if (typeof messageId !== "string" || messageId.length === 0) return { ok: false, error: "invalid-message-id" };
    if (typeof newText !== "string" || newText.trim().length === 0) return { ok: false, error: "empty-text" };
    return requestTurn(group, { kind: "edit", messageId, text: newText }, { gesture, surface: keyboardSurface });
  });

  /**
   * The checks a turn-review request must pass, and keep passing while it runs: the same window group, an idle
   * conversation, the same session, working directory and extra directories, and the same latest turn.
   */
  const turnReviewScope = (group: ChatGroupContext, expectedSessionId: string):
    | { ok: false; error: TurnReviewError }
    | { ok: true; sessionId: string; turnId: string; context: () => { cwd: string; extraAllowedDirectories: string[] }; settled: () => boolean } => {
    const loop = group.loop;
    if (group.surfaceRuntime.activity.isBusy()) return { ok: false, error: STREAMING_ACTIVE };
    if (expectedSessionId !== loop.getSessionId()) return { ok: false, error: "turn-review-stale" };
    const sessionEpoch = loop.getSessionEpoch();
    const turnId = latestReviewTurnId(loop);
    if (!turnId) return { ok: false, error: "turn-review-unavailable" };
    const cwd = loop.getSessionExecutionCwd();
    const extraAllowedDirectories = [...loop.getTurnAdditionalDirectories()];

    let contextChanged = false;
    const isCurrent = (): boolean => {
      const currentExtraAllowedDirectories = loop.getTurnAdditionalDirectories();
      return isGroupActive(group)
        && !group.surfaceRuntime.activity.isBusy()
        && loop.getSessionId() === expectedSessionId
        && loop.getSessionEpoch() === sessionEpoch
        && loop.getSessionExecutionCwd() === cwd
        && currentExtraAllowedDirectories.length === extraAllowedDirectories.length
        && currentExtraAllowedDirectories.every((directory, index) => directory === extraAllowedDirectories[index])
        && latestReviewTurnId(loop) === turnId;
    };
    return {
      ok: true,
      sessionId: expectedSessionId,
      turnId,
      context: () => {
        if (!isCurrent()) {
          contextChanged = true;
          throw new Error("turn-review-context-changed");
        }
        return { cwd, extraAllowedDirectories };
      },
      settled: () => !contextChanged && isCurrent(),
    };
  };

  const readTurnReview = groupCommand("chat.getTurnReview", async (group, { sessionId }: { sessionId: string }): Promise<TurnReviewResult> => {
    const scope = turnReviewScope(group, sessionId);
    if (!scope.ok) return scope;
    const review = await getTurnChangeReview(scope.sessionId, scope.turnId, scope.context, { currentDetails: true });
    if (!scope.settled()) return { ok: false, error: "turn-review-stale" };
    return review;
  });
  ipcMain.handle(CHANNELS.chat.getTurnReview, async (e, expectedSessionId: unknown, chatGroupId?: unknown): Promise<TurnReviewResult> => {
    if (!admitHostRendererSender(e, CHANNELS.chat.getTurnReview)) return { ok: false, error: "unauthorized-frame" };
    if (typeof expectedSessionId !== "string" || !isValidSessionId(expectedSessionId)) return { ok: false, error: "invalid-input" };
    return readTurnReview(groupOf(e, chatGroupId, CHANNELS.chat.getTurnReview), { sessionId: expectedSessionId });
  });

  const decideReview = groupCommand("chat.decideTurnReview", async (
    group, { sessionId, decision }: { sessionId: string; decision: NonNullable<ReturnType<typeof parseTurnReviewDecision>> },
  ): Promise<TurnReviewResult> => {
    const scope = turnReviewScope(group, sessionId);
    if (!scope.ok) return scope;
    // The decision was made on one turn's review; if a later turn has become the latest since, nothing is written.
    if (decision.turnId !== scope.turnId) return { ok: false, error: "turn-review-stale" };
    return decideTurnChange(scope.sessionId, decision.turnId, scope.context, decision);
  });
  // Keep or undo is the person's own action on their files: the host window sends it, and no card is shown.
  ipcMain.handle(CHANNELS.chat.decideTurnReview, async (e, expectedSessionId: unknown, decision: unknown, chatGroupId?: unknown): Promise<TurnReviewResult> => {
    if (!admitHostRendererSender(e, CHANNELS.chat.decideTurnReview)) return { ok: false, error: "unauthorized-frame" };
    const parsed = parseTurnReviewDecision(decision);
    if (!parsed) return { ok: false, error: "invalid-input" };
    if (typeof expectedSessionId !== "string" || !isValidSessionId(expectedSessionId)) return { ok: false, error: "invalid-input" };
    return decideReview(groupOf(e, chatGroupId, CHANNELS.chat.decideTurnReview), { sessionId: expectedSessionId, decision: parsed });
  });

  const rewind = groupCommand("chat.rewindTo", (group, { messageId, mode }: { messageId: string; mode: RewindMode }) => {
    const conversationLoop = group.loop;
    const mutation = group.turns.trackSessionMutation(async () => {
      const history = conversationLoop.getHistory().getMessages() as GenericMessage[];
      const historyIndex = historyIndexOfMessageId(history, messageId);
      if (historyIndex < 0) return { ok: false, error: "message-not-found" };
      const target = history[historyIndex];
      if (target.role !== "user") return { ok: false, error: "not-a-user-message" };
      // Resolve all composer input before truncation; refuse if it cannot be restored whole.
      const restorable = mode === "code" ? { ok: true as const, text: "" } : restorableRewindInput(target);
      if (!restorable.ok) return { ok: false, error: restorable.error };
      const personaPromptId = personaPromptIdFromUserMessage(target);
      if (!personaPromptId.ok) return { ok: false, error: personaPromptId.error };
      const sessionId = conversationLoop.getSessionId();
      if (mode !== "conversation") {
        const restored = await restoreCodeCheckpoint(sessionId, messageId, () => ({
          cwd: conversationLoop.getSessionExecutionCwd(),
          extraAllowedDirectories: conversationLoop.getTurnAdditionalDirectories(),
        }));
        if (!restored.ok) {
          logPermissionEvent("code_checkpoint_refused", { sessionId: permissionLogId(sessionId, "session") }, "warn");
          return restored;
        }
        logPermissionEvent("code_checkpoint_restored", { sessionId: permissionLogId(sessionId, "session") });
        if (mode === "code") return { ok: true, text: "" };
      }
      // Prune boundaries discarded by this rewind, not those absent after earlier compactions.
      const discarded = history.slice(historyIndex);
      // Persist first. An unreadable sidecar or a failed save must leave the
      // live history and its quote evidence intact for a retry.
      await memoryManager.sessions.pruneCheckpointsDiscardedByRewind(sessionId, discarded);
      await memoryManager.sessions.saveSession(sessionId, history.slice(0, historyIndex));
      conversationLoop.getHistory().truncate(historyIndex);
      return {
        ok: true,
        text: restorable.text,
        ...(personaPromptId.personaPromptId !== undefined
          ? { personaPromptId: personaPromptId.personaPromptId }
          : {}),
      };
    });
    return mutation ?? { ok: false, error: STREAMING_ACTIVE };
  });
  // Restore code before history mutation; code-only restore leaves history intact and rewind persists its own truncation.
  ipcMain.handle(CHANNELS.chat.rewindTo, async (e, messageId: string, chatGroupId?: unknown, mode: unknown = "conversation") => {
    if (!admitHostRendererSender(e, CHANNELS.chat.rewindTo)) return UNAUTHORIZED_FRAME;
    if (!isRewindMode(mode)) return { ok: false, error: "invalid-rewind-mode" };
    const group = groupOf(e, chatGroupId, CHANNELS.chat.rewindTo);
    if (typeof messageId !== "string" || messageId.length === 0) return { ok: false, error: "invalid-message-id" };
    return rewind(group, { messageId, mode });
  });

  const readModel = groupCommand(CHANNELS.chat.conversationModel, (group): ConversationModelReadResult => {
    const view = conversationModelView(settingsService, group.loop);
    // An empty chat is on screen, so its first message is next.
    if (view.automatic && !view.pick) void wakeLocalJudge(deps);
    return { ok: true, view };
  });
  ipcMain.handle(CHANNELS.chat.conversationModel, async (e, chatGroupId?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.conversationModel)) return UNAUTHORIZED_FRAME;
    return readModel(groupOf(e, chatGroupId, CHANNELS.chat.conversationModel), {});
  });
  // The person's own choice for one conversation: it wins over the orchestrator and over an earlier one, from the next turn on.
  const setModel = createCoreCommands().gestureCommand(CHANNELS.chat.conversationModelSet, async (
    { loop, sessionId, choice }: { loop: CoreTurnLoop; sessionId: unknown; choice: unknown },
  ): Promise<ConversationModelSetResult> => {
    const conversationLoop = groupAt(loop).loop;
    if (sessionId !== conversationLoop.getSessionId()) return { ok: false, error: "session-mismatch" };
    if ((choice as Partial<ConversationModelRequest["choice"]> | null)?.kind === "auto") {
      if (conversationModelView(settingsService, conversationLoop).auto !== "ready") return { ok: false, error: "invalid-args" };
      await conversationLoop.resumeModelPick();
      return { ok: true };
    }
    if (isSubAgentChoice(choice)) {
      await conversationLoop.pickSubAgentModels(choice.byTask);
      return { ok: true };
    }
    const chosen = routeOfChoice(settingsService, choice);
    if (!chosen) return { ok: false, error: "invalid-args" };
    await conversationLoop.setConversationRoute(chosen.route);
    return { ok: true };
  });
  ipcMain.handle(CHANNELS.chat.conversationModelSet, async (e, payload: unknown, chatGroupId?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.conversationModelSet)) return UNAUTHORIZED_FRAME;
    const { sessionId, choice, intent } = (payload ?? {}) as Partial<ConversationModelRequest> & { intent?: unknown };
    const { address } = groupOf(e, chatGroupId, CHANNELS.chat.conversationModelSet);
    return setModel(e.sender, intent, { loop: address, sessionId, choice });
  });

  const forkAt = groupCommand("chat.fork", (group, { messageId }: { messageId: unknown }) => {
    const conversationLoop = group.loop;
    const mutation = group.turns.trackSessionMutation(async () => {
      const current = conversationLoop.getHistory().getMessages() as GenericMessage[];
      let upto = current.length;
      // Omitted id branches the whole conversation; an unresolved explicit id must fail.
      if (typeof messageId === "string" && messageId.length > 0) {
        const historyIndex = historyIndexOfMessageId(current, messageId);
        if (historyIndex < 0) return { ok: false, sessionId: null, error: "message-not-found" };
        upto = Math.min(historyIndex + 1, current.length);
      }
      const sliced = current.slice(0, upto);
      // Repair tool-call/result pairing before writing the forked session.
      const { messages: slice, removedMessages, removedToolCalls } = normalizeToolPairInvariant(sliced);
      if (removedMessages > 0 || removedToolCalls > 0) {
        log.warn(
          `chat:fork repaired ${removedMessages} messages + ${removedToolCalls} tool calls from the forked slice`,
        );
      }
      const sourceSessionId = conversationLoop.getSessionId();
      // Read before anything is saved: a branch without it would lose its project, summary and model for good.
      const read = memoryManager.sessions.readSessionMetadataStrict(sourceSessionId);
      const unreadable = unreadableCode(read);
      if (unreadable) return { ok: false, sessionId: null, error: unreadable };
      const currentMeta = knownMetadata(read);
      if (current.length > 0) {
        await memoryManager.sessions.saveSession(sourceSessionId, current);
      }
      const newId = createDlpSafeUuid();
      const forkSlice = memoryManager.sessions.rehydrateToolResultArtifacts(sourceSessionId, slice) as GenericMessage[];
      await memoryManager.sessions.saveSession(newId, forkSlice);
      await memoryManager.sessions.saveSessionMetadata(newId, {
        sessionKind: currentMeta?.sessionKind ?? conversationLoop.getSessionKind(),
        ...(conversationLoop.sessionToolHelp ? { toolHelp: conversationLoop.sessionToolHelp } : {}),
        ...(currentMeta?.routineId ? { routineId: currentMeta.routineId } : {}),
        ...(currentMeta?.routineTitle ? { routineTitle: currentMeta.routineTitle } : {}),
        ...(currentMeta?.routineFiredAt ? { routineFiredAt: currentMeta.routineFiredAt } : {}),
        ...(currentMeta?.projectRoot ? { projectRoot: currentMeta.projectRoot } : {}),
        ...(currentMeta?.projectName ? { projectName: currentMeta.projectName } : {}),
        ...(currentMeta?.summaryPreamble ? { summaryPreamble: currentMeta.summaryPreamble } : {}),
        ...(currentMeta?.chatRoute ? { chatRoute: currentMeta.chatRoute } : {}),
        ...(currentMeta?.modelPick ? { modelPick: currentMeta.modelPick } : {}),
      });
      const loaded = await conversationLoop.loadSession(newId);
      if (loaded) registerGroupApprovalOwner(group);
      if (loaded && conversationLoop.getSessionKind() === "main" && isPrimaryGroup(group)) {
        await memoryManager.sessions.markMainActiveResume(newId).catch((err: unknown) => {
          log.warn("chat:fork markMainActiveResume failed: %s", (err as Error).message);
        });
      }
      return { ok: loaded, sessionId: loaded ? newId : null };
    });
    return mutation ?? { ok: false, sessionId: null, error: STREAMING_ACTIVE };
  });
  ipcMain.handle(CHANNELS.chat.fork, async (e, messageId: unknown, chatGroupId?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.fork)) return UNAUTHORIZED_FRAME;
    return forkAt(groupOf(e, chatGroupId, CHANNELS.chat.fork), { messageId });
  });
  ipcMain.handle(CHANNELS.chat.continueLastUser, async (e, payload: unknown, chatGroupId?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.continueLastUser)) return UNAUTHORIZED_FRAME;
    const p = payload as { sessionId?: unknown; intent?: unknown; branchContinuation?: unknown };
    if (typeof p?.sessionId !== "string") return { ok: false, error: "invalid-args" };
    const { sessionId, branchContinuation } = p;
    // Auto-continue spends the branch click's single-use grant. Other requests need their own click.
    const click = branchContinuation === undefined ? captureKeyboardGesture(p.intent) : undefined;
    if (branchContinuation === undefined && !click) return USER_KEYBOARD_REQUIRED;
    const keyboardSurface = captureKeyboardSurface(e.sender);
    const group = groupOf(e, chatGroupId, CHANNELS.chat.continueLastUser);
    // Spend the grant before any refusal so an attempt from an offline window cannot be repeated.
    const gesture = click ?? redeemBranchContinuation(group, group.loop, branchContinuation, sessionId);
    if (!keyboardSurface) return INPUT_ATTESTATION_REFUSED;
    if (sessionId !== group.loop.getSessionId()) return { ok: false, error: "session-mismatch" };
    if (!gesture) return BRANCH_CONTINUATION_REFUSED;
    return requestTurn(group, { kind: "continue", threadId: sessionId }, { gesture, surface: keyboardSurface });
  });

  const retryTurn = (group: ChatGroupContext, options: Extract<CoreTurnRequest, { kind: "retry" }>, intent: VerifiedUserKeyboardIntent) => {
    const turn = group.turns.tryStreamTurn(async (transport) => {
      const prevLlm = llmSettingsForRoute(settingsService, group.loop.conversationRoute);
      const provider = prevLlm.provider;
      const prevBlock = getLlmVendorSettings(prevLlm.vendors, provider);
      const retryThinking = {
        enableThinking: options.enableThinking ?? true,
        thinkingBudgetTokens: normalizeLlmThinkingBudgetTokens(
          options.thinkingBudgetTokens ?? getLlmThinkingBudgetLimit(prevBlock.outputTokenLimit),
          prevBlock.outputTokenLimit,
        ),
      };
      return group.turns.continueFromLastUserTurnWithinLease(
        { requireTerminalUser: false, userKeyboardIntent: intent, thinkingOverride: retryThinking },
        transport,
      );
    });
    return turn ?? { ok: false, error: STREAMING_ACTIVE };
  };

  ipcMain.handle(CHANNELS.chat.retryEffort, async (
    e,
    opts?: { thinkingBudgetTokens?: number; enableThinking?: boolean },
    chatGroupId?: unknown,
    intent?: unknown,
  ) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.retryEffort)) return UNAUTHORIZED_FRAME;
    // Retrying replays the user's request: their turn only with the click's consumed gesture intent.
    const gesture = captureKeyboardGesture(intent);
    if (!gesture) return USER_KEYBOARD_REQUIRED;
    const keyboardSurface = captureKeyboardSurface(e.sender);
    if (!keyboardSurface) return INPUT_ATTESTATION_REFUSED;
    if (opts?.enableThinking !== undefined && typeof opts.enableThinking !== "boolean") return { ok: false, error: "invalid-args" };
    const group = groupOf(e, chatGroupId, CHANNELS.chat.retryEffort);
    const { enableThinking, thinkingBudgetTokens } = opts ?? {};
    return requestTurn(group, {
      kind: "retry", ...(enableThinking === undefined ? {} : { enableThinking }), ...(thinkingBudgetTokens === undefined ? {} : { thinkingBudgetTokens }),
    }, { gesture, surface: keyboardSurface });
  });

  // The core's side of the turns this window starts.
  const startTurn = loopbackRequest("main", "turn/start", async ({ loop, request, keyboard, attachments }) => {
    const group = groupAt(loop);
    const start = async () => {
      const intent = receiveUserKeyboardIntent(keyboard, keyboardTextOf(request));
      if (request.kind === "send") return sendMessage(group, request, takeAttachments(loop, request.payload, attachments), intent);
      if (!intent) return INPUT_ATTESTATION_REFUSED;
      if (request.kind === "continue") {
        return group.turns.continueFromLastUserTurn({ requireTerminalUser: true, userKeyboardIntent: intent }, request.threadId);
      }
      if (request.kind === "edit") return resendEdited(group, request, intent);
      if (request.kind === "retry") return retryTurn(group, request, intent);
      if (request.kind === "side") throw new Error("A side chat turn has its own core side");
      return runRoutinePanelRequest(() => group.commandPort.execute(DESKTOP_CONVERSATION_ACTOR, {
        kind: "message.send",
        keyboardIntent: intent,
        payload: { ...USER_GESTURE, suggested: true, input: t("routinePanel.naturalRoutinePrompt", { input: request.input }) },
      }));
    };
    return { outcome: wireObject(await start().catch(refuseFailedAttestation) as object) };
  });
  const requestTurn = async (
    group: ChatGroupContext, request: CoreTurnRequest, keyboard?: { gesture: unknown; surface: SurfaceRef }, attachments?: CoreTurnAttachments,
  ) =>
    (await sendWithKeyboardProof(keyboard, keyboardTextOf(request), proof => startTurn({
      deadlineMs: TURN_DEADLINE_MS, loop: group.address, request, ...(proof && { keyboard: proof }), ...(attachments && { attachments }),
    }))).outcome;

  const exportBody = sessionCommand("chat.export", ({ format, target }: { format: "markdown" | "json"; target?: unknown }) => {
    const loadedSessionId = conversationLoop.getSessionId();
    let sessionId = loadedSessionId;
    let messages: GenericMessage[];
    if (typeof target === "string" && target !== loadedSessionId) {
      if (!isValidSessionId(target)) return { ok: false as const, error: "invalid-session" };
      const stored = memoryManager.sessions.loadSession(target);
      // A missing export target must fail instead of exporting another conversation under its name.
      if (!Array.isArray(stored)) return { ok: false as const, error: "not-found" };
      sessionId = target;
      messages = stored as GenericMessage[];
    } else {
      messages = conversationLoop.getHistory().getMessages() as GenericMessage[];
    }
    if (messages.length === 0) return { ok: false as const, error: "empty" };
    let body: string;
    if (format === "json") {
      body = JSON.stringify({ sessionId, exportedAt: new Date().toISOString(), messages }, null, 2);
    } else {
      const exportedAt = new Date().toISOString();
      const lines: string[] = [t("be_chatDomain.exportHeading"), ``, t("be_chatDomain.exportSessionLine", { sessionId }), t("be_chatDomain.exportTimeLine", { exportedAt }), ``];
      lines.push(...transcriptMarkdownLines(messages));
      body = lines.join("\n");
    }
    return { ok: true as const, sessionId, body };
  });
  // Export the named session, never whichever conversation happens to be loaded.
  ipcMain.handle(CHANNELS.chat.export, async (
    e,
    format: "markdown" | "json",
    targetSessionId?: unknown,
  ) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.export)) return UNAUTHORIZED_FRAME;
    const { writeFile } = await import("node:fs/promises");
    const win = mainWindowForContents(e.sender) ?? getMainWindow();
    if (format !== "markdown" && format !== "json") return { ok: false, error: "invalid-format" };
    const exported = await exportBody({ format, target: targetSessionId });
    if (!exported.ok) return exported;
    const { sessionId, body } = exported;

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const defaultName = `ave-chat-${sessionId.slice(0, 8)}-${stamp}.${format === "markdown" ? "md" : "json"}`;
    const dialogOptions = {
      title: t("mainDialog.exportConversationTitle"),
      defaultPath: defaultName,
      filters: format === "markdown"
        ? [{ name: "Markdown", extensions: ["md"] }]
        : [{ name: "JSON", extensions: ["json"] }],
    };
    const res = win
      ? await pickNativeSavePath(win, dialogOptions)
      : await pickNativeSavePath(dialogOptions);
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };

    await writeFile(res.filePath, body, "utf-8");
    return { ok: true, filePath: res.filePath };
  });

  registerSkillMemoryHandlers(deps);

  const updateRow = sessionCommand("chat.sessionUpdate", (
    { sessionId, fields }: { sessionId: string; fields: Parameters<typeof memoryManager.sessions.updateSessionRowFields>[1] },
  ) => memoryManager.sessions.updateSessionRowFields(sessionId, fields));
  // Row edits share one channel so title, archive, and other row changes address the same conversation.
  ipcMain.handle(CHANNELS.chat.sessionUpdate, async (e, payload: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.sessionUpdate)) return UNAUTHORIZED_FRAME;
    const raw = (payload ?? {}) as {
      sessionId?: unknown;
      title?: unknown;
      archived?: unknown;
      unread?: unknown;
    };
    if (!isValidSessionId(raw.sessionId)) return { ok: false, error: "invalid-session" };
    if (!memoryManager.sessions.hasSessionMetadataFile(raw.sessionId)
      && !Array.isArray(memoryManager.sessions.loadSession(raw.sessionId))) {
      return { ok: false, error: "not-found" };
    }
    const edit = conversationRowFields(raw.sessionId, raw, new Date().toISOString());
    if (!edit.ok) return edit;
    const { fields } = edit;
    const sessionId = raw.sessionId;
    const skillMemory = deps.conversationLoop.deps?.skillMemory;
    const metadata = fields.archivedAt && skillMemory ? metadataIfReadable(memoryManager.sessions.readSessionMetadataStrict(sessionId)) : undefined;
    const holder = metadata ? groupHolding(sessionId) : undefined;
    const projectRoot = metadata?.projectRoot ?? holder?.loop.getSessionProjectRoot();
    const archiveAuthority = projectRoot && !metadata?.archivedAt
      && (!holder || (isGroupActive(holder) && !holder.loop.hasActiveTurn() && !holder.surfaceRuntime.activity.isBusy()
        && contentsOf(holder) === e.sender))
      && isAttendedSkillMemoryOwner(e) && securitySettingsGestures.consume(e.sender, {
        channel: CHANNELS.chat.sessionUpdate,
        payload: { sessionId, archived: true },
      });
    await updateRow({ sessionId, fields });
    const saved = archiveAuthority ? metadataIfReadable(memoryManager.sessions.readSessionMetadataStrict(sessionId)) : null;
    if (archiveAuthority && projectRoot && fields.archivedAt && saved?.archivedAt === fields.archivedAt) {
      const { sender, senderFrame } = e;
      await skillMemory?.queueArchive(sessionId, projectRoot, `archive:${createDlpSafeUuid()}`,
        () => !sender.isDestroyed() && senderFrame === sender.mainFrame);
    }
    return { ok: true };
  });

  // Guard each deletion against the loop holding that conversation. Unrelated sessions need no turn lease.
  const deleteConversationsCore = async (ids: readonly string[], { schedulesToDelete }: ConversationDeleteOptions): Promise<ConversationDeleteResults> => {
    const deleteConversation = async (sessionId: string, holder: ChatGroupContext | undefined) => {
      try {
        await endShellSession(sessionId, { forDeletion: true });
      } catch (error) {
        if (error instanceof ShellSessionCleanupError) return { ok: false as const, error: error.code };
        throw error;
      }
      const schedules = schedulesToDelete?.get(sessionId);
      await memoryManager.sessions.deleteSession(sessionId, schedulesToDelete ? new Set(schedules) : undefined);
      // Its "This session" rules, approvals and network hosts end with it.
      const { endSessionScopedPermissions } = await import("../../permissions/session-scope-end.js");
      endSessionScopedPermissions(sessionId, conversationLoop.permissionManager);
      deps.sessionGoalStore?.forget(sessionId);
      if (holder) {
        holder.loop.discardDeletedSession(sessionId);
        holder.inputQueue?.retire();
        holder.inputQueue = undefined;
      }
      if (isSuggestionsSession(sessionId)) await ensureSuggestionsSession(memoryManager);
      return { ok: true as const, wasLoaded: holder !== undefined };
    };
    const deleteOne = async (sessionId: string) => {
      const holder = groupHolding(sessionId);
      const loop = holder?.loop ?? conversationLoop;
      if (loop.deps.sessionHeldElsewhere?.(sessionId, holder === undefined)) return { ok: false as const, error: STREAMING_ACTIVE };
      const remove = () => memoryManager.sessions.tryTrackSessionDeletion(sessionId, () => deleteConversation(sessionId, holder));
      const mutation = holder ? holder.turns.trackSessionMutation(remove) : remove();
      return (await mutation) ?? { ok: false as const, error: STREAMING_ACTIVE };
    };
    const results: ConversationDeleteResults = [];
    for (const sessionId of ids) {
      try {
        results.push({ sessionId, ...await deleteOne(sessionId) });
      } catch (err) {
        log.warn("Conversation delete failed: %s", errorMessage(err));
        results.push({ sessionId, ok: false, error: "session-delete-failed" });
      }
    }
    return results;
  };
  conversationDeleter = deleteConversationsCore;
  registerConversationDeleteCore((ids) => deleteConversationsCore(ids, {}));
  conversationTurnHolder = (sessionId) => {
    const holder = groupHolding(sessionId);
    const loop = holder?.loop ?? conversationLoop;
    return loop.deps.sessionHeldElsewhere?.(sessionId, holder === undefined) === true
      || holder?.surfaceRuntime.activity.isBusy() === true;
  };

  type LinkedSchedules = Array<[sessionId: string, scheduleIds: readonly string[]]>;
  const deleteTargets = sessionCommand("chat.deleteTargets", ({ sessionIds }: { sessionIds: [string, ...string[]] }) => ({
    title: memoryManager.sessions.getSessionListEntry(sessionIds[0])?.title,
    linked: sessionIds.map((id) => [id, deps.routinesStore?.listChatScheduleIds(id) ?? []]) as LinkedSchedules,
  }));
  const deleteSessions = sessionCommand("chat.sessionDelete", ({ sessionIds, linked }: { sessionIds: string[]; linked?: LinkedSchedules }) =>
    deleteConversationsCore(sessionIds, linked ? { schedulesToDelete: new Map(linked) } : {}));
  ipcMain.handle(CHANNELS.chat.sessionDelete, async (e, payload: unknown): Promise<ChatSessionDeleteResult | ChatSessionBulkDeleteResult> => {
    if (!admitHostRendererSender(e, CHANNELS.chat.sessionDelete)) return { ok: false, error: UNAUTHORIZED_FRAME.error };
    const request = payload as { sessionId?: unknown; sessionIds?: unknown } | null;
    const bulk = Array.isArray(request?.sessionIds);
    const requestedIds: unknown[] = Array.isArray(request?.sessionIds) ? [...request.sessionIds] : [request?.sessionId];
    const [firstId] = requestedIds;
    if (!isValidSessionId(firstId) || !requestedIds.every(isValidSessionId)) return { ok: false, error: "invalid-session" };
    const sessionIds = new Set(requestedIds);
    // Name the one conversation being deleted, as the sidebar shows it, so the user can check the target before confirming.
    const { title, linked } = await deleteTargets({ sessionIds: [firstId, ...[...sessionIds].slice(1)] });
    const oneMessage = title ? t("mainDialog.deleteNamedConversationMessage", { title }) : t("mainDialog.deleteConversationMessage");
    const linkedCount = new Set(linked.flatMap(([, schedules]) => schedules)).size;
    // The choice comes from main's confirmation. Only the schedules covered by that confirmation can be removed.
    const win = mainWindowForContents(e.sender) ?? getMainWindow();
    const confirmOptions = {
      type: "warning" as const,
      buttons: linkedCount > 0
        ? [t("mainDialog.cancelButton"), t("mainDialog.deleteChatKeepSchedules"), t("mainDialog.deleteChatAndSchedules")]
        : [t("mainDialog.cancelButton"), t("mainDialog.deleteConversationConfirm")],
      defaultId: 0,
      cancelId: 0,
      message: bulk ? t("mainDialog.deleteConversationsMessage", { count: sessionIds.size }) : oneMessage,
      detail: linkedCount > 0
        ? t("mainDialog.deleteChatSchedulesDetail", { count: linkedCount })
        : t("mainDialog.deleteConversationDetail"),
    };
    const confirmation = win
      ? await showNativeMessage(win, confirmOptions)
      : await showNativeMessage(confirmOptions);
    const deleteSchedules = linkedCount > 0 && confirmation?.response === 2;
    if (confirmation?.response !== 1 && !deleteSchedules) return { ok: false, canceled: true };

    const results = await deleteSessions({ sessionIds: [...sessionIds], ...(deleteSchedules ? { linked } : {}) });
    const [first] = results;
    if (!bulk && first) {
      const { sessionId: _sessionId, ...result } = first;
      return result;
    }
    return { ok: true, results };
  });

  const importSession = sessionCommand("chat.import", async ({ text }: { text: string }) => {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return { ok: false, error: "invalid-json" };
    }

    const validated = validateImportedSessionJson(raw);
    if (!validated.ok) {
      return { ok: false, error: validated.error ?? "invalid-file-shape" };
    }

    const newSessionId = createDlpSafeUuid();
    await memoryManager.sessions.saveImportedSession(newSessionId, validated.messages);
    logPermissionEvent("chat_imported", { sessionId: permissionLogId(newSessionId, "session") });
    return { ok: true, sessionId: newSessionId, messageCount: validated.messages.length };
  });
  // Import is internal and always creates a fresh DLP-safe session id.
  ipcMain.handle(CHANNELS.chat.import, async (e) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.import)) return UNAUTHORIZED_FRAME;
    const { open } = await import("node:fs/promises");
    const win = mainWindowForContents(e.sender) ?? getMainWindow();
    const dialogOptions = {
      title: t("mainDialog.importConversationTitle"),
      filters: [{ name: "JSON", extensions: ["json"] }],
      properties: ["openFile"] as Array<"openFile">,
    };
    const res = win
      ? await pickNativeFiles(win, dialogOptions)
      : await pickNativeFiles(dialogOptions);
    if (res.canceled || res.filePaths.length === 0) return { ok: false, canceled: true };
    const filePath = res.filePaths[0];

    // Size-check and read through the same file handle to prevent path-swap races.
    let text: string;
    let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      fileHandle = await open(filePath, "r");
      const stats = await fileHandle.stat();
      // Reject oversized session files before reading or parsing.
      if (stats.size > MAX_SESSION_FILE_BYTES) {
        return { ok: false, error: "file-too-large" };
      }
      text = await fileHandle.readFile("utf-8");
    } catch {
      return { ok: false, error: "file-not-found" };
    } finally {
      await fileHandle?.close().catch(() => {});
    }

    return importSession({ text });
  });

  type CheckpointArgs = { sessionId: string; compactNum: number };
  const viewCheckpoint = groupCommand("chat.enterCheckpointView", ({ loop }, { sessionId, compactNum }: CheckpointArgs) => {
    if (sessionId !== loop.getSessionId()) return { error: "session-mismatch" };
    try {
      return loop.enterViewMode(compactNum) ?? { error: "checkpoint-not-found" };
    } catch (error) {
      if (error instanceof SessionMetadataUnreadableError) return { error: error.code };
      throw error;
    }
  });
  ipcMain.handle(CHANNELS.chat.enterCheckpointView, (e, payload: unknown, chatGroupId?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.enterCheckpointView)) return UNAUTHORIZED_FRAME;
    const group = groupOf(e, chatGroupId, CHANNELS.chat.enterCheckpointView);
    const p = payload as { sessionId?: unknown; compactNum?: unknown };
    if (typeof p?.sessionId !== "string" || !Number.isSafeInteger(p?.compactNum) || (p.compactNum as number) < 0) {
      return { error: "invalid-args" };
    }
    return viewCheckpoint(group, { sessionId: p.sessionId, compactNum: p.compactNum as number });
  });

  const leaveCheckpoint = groupCommand("chat.exitCheckpointView", ({ loop }) => { loop.exitViewMode(); return { ok: true }; });
  ipcMain.handle(CHANNELS.chat.exitCheckpointView, (e, chatGroupId?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.exitCheckpointView)) return UNAUTHORIZED_FRAME;
    const group = groupOf(e, chatGroupId, CHANNELS.chat.exitCheckpointView);
    return leaveCheckpoint(group, {});
  });

  type Branched = Awaited<ReturnType<ConversationLoop["branchFromCheckpoint"]>>;
  const branchAt = groupCommand("chat.branchFromCheckpoint", async (
    { loop, turns }, { sessionId, compactNum }: CheckpointArgs,
  ): Promise<(Branched | { error: string }) & { sourceEpoch?: number }> => {
    if (sessionId !== loop.getSessionId()) return { error: "session-mismatch" };
    const sourceEpoch = loop.getSessionEpoch();
    const mutation = turns.trackSessionMutation(async () => loop.branchFromCheckpoint(compactNum));
    if (!mutation) return { error: STREAMING_ACTIVE };
    try {
      const branched = await mutation;
      // A fork does not change the loop's session; one that did would leave nothing to bind the auto-continue grant to.
      return branched.shouldAutoContinue && loop.getSessionEpoch() === sourceEpoch ? { ...branched, sourceEpoch } : branched;
    } catch (err) {
      return { error: (err as Error).message };
    }
  });
  ipcMain.handle(CHANNELS.chat.branchFromCheckpoint, async (e, payload: unknown, chatGroupId?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.chat.branchFromCheckpoint)) return UNAUTHORIZED_FRAME;
    const p = payload as { sessionId?: unknown; compactNum?: unknown; intent?: unknown };
    // Captured now, from the click preload just reported; held below only for a fork that will auto-continue.
    const clickIntent = captureKeyboardGesture(p?.intent);
    if (clickIntent && !captureKeyboardSurface(e.sender)) return INPUT_ATTESTATION_REFUSED;
    const group = groupOf(e, chatGroupId, CHANNELS.chat.branchFromCheckpoint);
    // A newer branch supersedes an earlier one's pending continuation.
    branchContinuations.delete(group);
    if (typeof p?.sessionId !== "string" || !Number.isSafeInteger(p?.compactNum) || (p.compactNum as number) < 0) {
      return { error: "invalid-args" };
    }
    const { sourceEpoch, ...branched } = await branchAt(group, { sessionId: p.sessionId, compactNum: p.compactNum as number });
    if (sourceEpoch === undefined || clickIntent === undefined || !("newSessionId" in branched)) return branched;
    const continuation: BranchContinuation = {
      id: createDlpSafeUuid(), sourceSessionId: p.sessionId, targetSessionId: branched.newSessionId, issuedAt: Date.now(), sourceEpoch, intent: clickIntent,
    };
    branchContinuations.set(group, continuation);
    return { ...branched, branchContinuation: continuation.id };
  });
  const memoryGraph = (process.platform === "win32" ? registerWindowsMemoryMapHandlers : registerMemoryMapHandlers)(deps, parseMemoryProjectOptions);
  const readGraphSource = memoryGraph.readSource;
  const memoryConversationStores = () => {
    const runner = deps.getSubAgentRunner?.();
    const subagent = runner ? {
      loadSession: (sessionId: string) => {
        const result = runner.getPersistedTranscript({ childSessionId: sessionId });
        return result.ok ? result.messages.map((message) => ({ content: message.content, meta: { messageId: message.messageId } })) : null;
      },
      readSessionMetadataStrict: (sessionId: string) => runner.readPersistedSessionTitle(sessionId),
    } : undefined;
    return {
      main: memoryManager.sessions,
      ...(deps.sideChatMemoryManager ? { "side-chat": deps.sideChatMemoryManager.sessions } : {}),
      ...(subagent ? { subagent } : {}),
    };
  };
  handleCall(CHANNELS.memory.summariesGet, ["opts"], async ({ opts }: { opts?: unknown }) => {
    const project = parseMemoryProjectOptions(opts);
    if (!project.ok) return PROJECT_NOT_ALLOWED;
    const { readMemorySummaries } = await import("../../memory/memory-detail.js");
    return readMemorySummaries(memoryManager, project.options, memoryConversationStores(), defaultWorkspaceProject().projectRoot);
  });
  handleCall(CHANNELS.memory.detailGet, ["id", "opts", "contentRevision"], async ({ id, opts, contentRevision }: { id?: unknown; opts?: unknown; contentRevision?: unknown }) => {
    if (typeof id !== "string") return { ok: false, error: "invalid-input" };
    const project = parseMemoryProjectOptions(opts);
    if (!project.ok) return PROJECT_NOT_ALLOWED;
    if (contentRevision !== undefined && (typeof contentRevision !== "string" || !/^[a-f0-9]{64}$/.test(contentRevision))) {
      return { ok: false, error: "invalid-input" };
    }
    const source = contentRevision === undefined ? undefined : {
      contentRevision, read: () => readGraphSource(id, opts, contentRevision),
    };
    const { readMemoryDetail } = await import("../../memory/memory-detail.js");
    return readMemoryDetail(memoryManager, id, project.options, memoryConversationStores(), source);
  });
  handleCall(CHANNELS.memory.entriesDelete, ["filename", "opts"], async ({ filename, opts }: { filename?: unknown; opts?: unknown }) => {
    if (typeof filename !== "string") return { ok: false, error: "invalid-input" };
    const project = parseMemoryProjectOptions(opts);
    if (!project.ok) return PROJECT_NOT_ALLOWED;
    try {
      const { priorContent, entry } = await memoryManager.deleteMemory(filename, project.options, "user");
      // A delete from the panel has no conversation to notice in; the panel shows its own toast with this token.
      const undoToken = entry ? memorySaveNotices.deleted(undefined, entry, priorContent) : undefined;
      return { ok: true, ...(undoToken ? { undoToken } : {}) };
    } catch {
      // Do not disclose a path, title, or another project's memory scope to the renderer.
      return { ok: false, error: "write-failed" };
    }
  });
  handleCall(CHANNELS.memory.undo, ["token"], async ({ token }: { token?: unknown }) => {
    if (typeof token !== "string" || !UNDO_TOKEN_PATTERN.test(token)) return { ok: false, error: "invalid-input" };
    try {
      const answer = await memorySaveNotices.undo(token);
      return !answer.ok && answer.error === "not-found" ? await undoIdleWork(memoryManager, token) : answer;
    } catch {
      return { ok: false, error: "write-failed" };
    }
  });
  handleCall(CHANNELS.memory.retiredRestore, ["retiredFile", "opts"], async ({ retiredFile, opts }: { retiredFile?: unknown; opts?: unknown }) => {
    if (typeof retiredFile !== "string") return { ok: false, error: "invalid-input" };
    const project = parseMemoryProjectOptions(opts);
    if (!project.ok) return PROJECT_NOT_ALLOWED;
    try {
      const { entry } = await memoryManager.restoreRetiredMemory(retiredFile, project.options, "user");
      return { ok: true, title: entry.title };
    } catch (error) {
      // Do not disclose a path or another project's memory to the renderer; only a taken title is worth telling apart.
      return { ok: false, error: error instanceof RetiredMemoryConflictError ? "conflict" : "write-failed" };
    }
  });
  handleCall(CHANNELS.memory.entriesSearch, ["query", "opts"], ({ query, opts }: { query: string; opts?: unknown }) => {
    const project = parseMemoryProjectOptions(opts);
    if (!project.ok) return [];
    return memoryManager.searchMemoryEntries(query, project.options).map((note) => ({
      ...note,
      filename: note.filename,
      title: note.title,
      content: note.content,
      excerpt: note.content.replace(/^#\s+.+(?:\r?\n)+/, "").trim(),
      updatedAt: note.updatedAt ?? new Date().toISOString(),
      ...(note.projectRoot ? { projectRoot: note.projectRoot } : {}),
      ...(note.projectName ? { projectName: note.projectName } : {}),
    }));
  });
  handleCall(CHANNELS.memory.indexGet, ["opts"], ({ opts }: { opts?: unknown }) => {
    const project = parseMemoryProjectOptions(opts);
    if (!project.ok) return "";
    return memoryManager.getMemoryIndex(project.options);
  });
  handleCall(CHANNELS.memory.indexUpdateIfUnchanged, ["expectedContent", "nextContent"], ({ expectedContent, nextContent }: { expectedContent: string; nextContent: string }) => {
    return memoryManager.updateMemoryIndexIfUnchanged(expectedContent, nextContent);
  });
  handleCall(CHANNELS.memory.indexSectionsUpdate, ["sections"], async ({ sections }: { sections?: unknown }) => {
    if (!sections || typeof sections !== "object" || Array.isArray(sections)) {
      return { ok: false, error: "invalid-memory-sections" };
    }
    const candidate = sections as { urgentMemory?: unknown; references?: unknown };
    if (
      (candidate.urgentMemory !== undefined && typeof candidate.urgentMemory !== "string") ||
      (candidate.references !== undefined && typeof candidate.references !== "string")
    ) {
      return { ok: false, error: "invalid-memory-sections" };
    }
    await memoryManager.updateMemoryIndexSections({
      ...(candidate.urgentMemory !== undefined ? { urgentMemory: candidate.urgentMemory } : {}),
      ...(candidate.references !== undefined ? { references: candidate.references } : {}),
    });
    return { ok: true };
  });
  handleCall(CHANNELS.memory.sessionsList, ["opts"], ({ opts }: { opts?: unknown }) => {
    const project = parseMemoryProjectOptions(opts);
    if (!project.ok) return [];
    return memoryManager.sessions.listSessionEntries(50, project.options);
  });
  const createSearchReader = process.platform === "win32" ? createWindowsSessionSearchReader : createCoreSessionSearchReader;
  const searchSessions = createSessionsSearchHandler(createSearchReader(memoryManager.sessions, parseMemoryProjectOptions), watchRendererLifetime);
  ipcMain.handle(CHANNELS.memory.sessionsSearch, (e, query: string, opts?: unknown, intent?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.memory.sessionsSearch)) return UNAUTHORIZED_FRAME;
    return searchSessions(e, query, opts, intent);
  });
  handleCall(CHANNELS.memory.agentsMdGet, [], () => {
    return { ...memoryManager.getAgentsMdEditorDocument(), refreshStatus: getAgentsRefreshStatus() };
  });
  handleCall(CHANNELS.memory.agentsMdUpdate, ["baseline", "content"], async ({ baseline, content }: { baseline?: unknown; content?: unknown }) => {
    if (typeof baseline !== "string" || !SHA256_HEX.test(baseline) || typeof content !== "string") {
      return { ok: false, error: "invalid-arguments" } as const;
    }
    return memoryManager.updateAgentsMdIfUnchanged(baseline, content);
  });
  handleCall(CHANNELS.memory.userPrefsGet, [], () => {
    return memoryManager.getUserPreferences();
  });
  handleCall(CHANNELS.memory.userPrefsUpdate, ["content"], ({ content }: { content: string }) => {
    return memoryManager.updateUserPreferences(content);
  });
  handleCall(CHANNELS.memory.userPrefsRefresh, [], async () => {
    if (!preferenceRefreshService) {
      return { ok: false, error: "preference-refresh-service-unavailable" };
    }
    try {
      const result = await preferenceRefreshService.refresh({ reason: "manual" });
      return {
        ok: true,
        content: result.content,
        refreshedAt: result.refreshedAt,
        sources: result.sources,
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  handleCall(CHANNELS.memory.longTermRefresh, [], async () => {
    if (!memoryConsolidationService) {
      return { ok: false, error: "memory-consolidation-service-unavailable" };
    }
    try {
      // The default project consolidates as its own project scope, separate from global memory.
      const project = sessionMemoryProject(conversationLoop);
      const result = await memoryConsolidationService.refresh({
        reason: "manual",
        ...(project ? { project } : {}),
      });
      return { ok: true, ...result };
    } catch (error) {
      // Keep provider and source failures host-only; renderer replies use stable envelopes.
      log.warn("manual long-term memory consolidation failed: %s", errorMessage(error));
      return { ok: false, error: "memory-consolidation-failed" };
    }
  });

  handleCall(CHANNELS.starred.list, [], () => {
    if (!starredStore) return [];
    return starredStore.list();
  });
  handleCall(CHANNELS.starred.add, ["entry"], async ({ entry }: { entry?: { sessionId?: string; messageIndex: number; role: string; text: string } }) => {
    if (!starredStore) return { ok: false, error: "no-starred-store" };
    if (typeof entry?.messageIndex !== "number" || entry.messageIndex < -1) return { ok: false, error: "invalid-index" };
    if (typeof entry?.text !== "string") return { ok: false, error: "invalid-text" };
    const sessionId = entry.sessionId ?? conversationLoop.getSessionId();
    const record = await starredStore.add({ sessionId, messageIndex: entry.messageIndex, role: entry.role, text: entry.text });
    return { ok: true, entry: record };
  });
  handleCall(CHANNELS.starred.remove, ["opts"], async ({ opts }: { opts?: { id?: string; sessionId?: string; messageIndex?: number } }) => {
    if (!starredStore) return { ok: false, error: "no-starred-store" };
    if (opts?.id) return { ok: await starredStore.remove(opts.id) };
    if (opts?.sessionId && typeof opts.messageIndex === "number") {
      return { ok: await starredStore.removeBySessionAndIndex(opts.sessionId, opts.messageIndex) };
    }
    return { ok: false, error: "invalid-args" };
  });

  // Lazy verbatim results exist only in the active session; session switching must not read stale content.
  const verbatimResult = groupCommand("chat.getVerbatimToolResult", (group, { sessionId, toolUseId }: { sessionId: string; toolUseId: string }) => {
    if (sessionId !== group.loop.getSessionId()) return null;
    const messages = group.loop.getHistory().getMessages() as GenericMessage[];
    const msg = messages.find(
      (m): m is Extract<GenericMessage, { role: "tool_result" }> =>
        m.role === "tool_result" && m.toolUseId === toolUseId,
    );
    if (!msg) return null;
    const content = msg.content;
    if (typeof content !== "string") return null;
    const artifact = isToolResultStubContent(content) && !msg.meta?.artifactUnavailable
      ? memoryManager.sessions.loadToolResultArtifact(sessionId, toolUseId)
      : null;
    if (!artifact && msg.meta?.compactedAt === undefined && msg.meta?.truncated === undefined) return null;
    if (msg.meta?.serializedStub === true && isToolResultStubContent(content) && !artifact) return null;
    const source = artifact?.content ?? content;
    const verbatim = maskSensitiveData(source, { pii: isPiiRedactionEnabled() }).masked;
    let lineCount = 1;
    for (let i = 0; i < verbatim.length; i++) {
      if (verbatim.charCodeAt(i) === 10) lineCount++;
    }
    return { content: verbatim, lineCount };
  });
  ipcMain.handle(
    CHANNELS.chat.getVerbatimToolResult,
    (e, { sessionId, toolUseId }: { sessionId: string; toolUseId: string }, chatGroupId?: unknown) => {
      if (!admitHostRendererSender(e, CHANNELS.chat.getVerbatimToolResult)) return null;
      return verbatimResult(groupOf(e, chatGroupId, CHANNELS.chat.getVerbatimToolResult), { sessionId, toolUseId });
    },
  );

  // Resolve child transcript handles from isolated storage; never expose host paths.
  const childTranscript = groupCommand("chat.getSubAgentTranscript", (group, p: Record<string, unknown>) => {
    const originSessionId = typeof p.originSessionId === "string" && isValidSessionId(p.originSessionId)
      ? p.originSessionId
      : "";
    if (!originSessionId) return { ok: false, error: "invalid-origin-session-id" };
    const sidebarRead = p.scope === "sidebar";
    if (p.scope !== undefined && !sidebarRead) return { ok: false, error: "invalid-read-scope" };
    if (!sidebarRead && originSessionId !== group.loop.getSessionId()) {
      return { ok: false, error: "origin-session-not-active" };
    }
    const runner = deps.getSubAgentRunner?.();
    if (!runner) return { ok: false, error: "sub-agent-runner-unavailable" };
    const childSessionId = typeof p.childSessionId === "string" && isValidSessionId(p.childSessionId)
      ? p.childSessionId
      : undefined;
    if (!childSessionId) return { ok: false, error: "invalid-child-session-id" };
    // Sidebar reads require persisted ownership, including children of inactive or deleted parents.
    const ownedByOrigin = runner.isPersistedSpawnOfOrigin?.(originSessionId, childSessionId) === true;
    if (!ownedByOrigin) {
      if (sidebarRead) return { ok: false, error: "sub-agent-reference-not-found" };
      const messages = memoryManager.sessions.rehydrateToolResultArtifacts(
        originSessionId,
        group.loop.getHistory().getMessages(),
      ) as GenericMessage[];
      if (!hasParentSubAgentReference(messages, childSessionId)) {
        return { ok: false, error: "sub-agent-reference-not-found" };
      }
    }
    return runner.getPersistedTranscript({
      originSessionId,
      childSessionId,
    });
  });
  ipcMain.handle(
    CHANNELS.chat.getSubAgentTranscript,
    (e, payload: unknown, chatGroupId?: unknown) => {
      if (!admitHostRendererSender(e, CHANNELS.chat.getSubAgentTranscript)) return { ok: false, error: "unauthorized-frame" };
      return childTranscript(groupOf(e, chatGroupId, CHANNELS.chat.getSubAgentTranscript), (payload ?? {}) as Record<string, unknown>);
    },
  );

  const writeDiff = sessionCommand("chat.getWriteDiff", ({ sessionId, toolUseId }: { sessionId: string; toolUseId: string }) =>
    readDiffSidecar(sessionId, toolUseId));
  // Load oversized write diffs from the sidecar instead of truncated tool content.
  ipcMain.handle(
    CHANNELS.chat.getWriteDiff,
    async (e, payload: unknown): Promise<WriteDiffRecord | null> => {
      if (!admitHostRendererSender(e, CHANNELS.chat.getWriteDiff)) return null;
      const p = (payload ?? {}) as Record<string, unknown>;
      const sessionId = typeof p.sessionId === "string" ? p.sessionId : "";
      const toolUseId = typeof p.toolUseId === "string" ? p.toolUseId : "";
      if (!sessionId || !toolUseId || !isSafeId(sessionId) || !isSafeId(toolUseId)) {
        return null;
      }
      return writeDiff({ sessionId, toolUseId });
    },
  );

  // Reload pending questions only into the window holding their session.
  ipcMain.handle(ASK_USER_QUESTION_PENDING_CHANNEL, (e) => {
    if (!admitHostRendererSender(e, ASK_USER_QUESTION_PENDING_CHANNEL)) return UNAUTHORIZED_FRAME;
    const surface = surfaceForContents(e.sender);
    return askUserQuestionGate && surface ? askUserQuestionGate.listPending(surface) : [];
  });

  const answerQuestion = desktopCalls.request("main", "question/answer", ({ target, response }) =>
    askUserQuestionGate?.resolve(response as unknown as import("../../main/ask-user-question-gate.js").AskUserQuestionResponse, target) ?? false);
  ipcMain.handle(ASK_USER_QUESTION_RESPOND_CHANNEL, async (e, response: unknown) => {
    if (!admitHostRendererSender(e, ASK_USER_QUESTION_RESPOND_CHANNEL)) return UNAUTHORIZED_FRAME;
    if (!askUserQuestionGate) {
      return { ok: false, error: "ask-user-question gate not configured" };
    }
    const r = (response ?? {}) as Record<string, unknown>;
    const requestId = typeof r.requestId === "string" ? r.requestId : "";
    if (!requestId) return { ok: false, error: "invalid-request-id" };
    const rawAnswers = Array.isArray(r.answers) ? (r.answers as unknown[]) : null;
    const answers = rawAnswers
      ? rawAnswers.map((entry) => {
          const a = (entry ?? {}) as Record<string, unknown>;
          const multiRaw = Array.isArray(a.choices) ? (a.choices as unknown[]) : null;
          const choices = multiRaw
            ? multiRaw.filter((c): c is string => typeof c === "string" && c.length > 0)
            : undefined;
          return wireObject({
            choice: typeof a.choice === "string" ? a.choice : undefined,
            choices: choices && choices.length > 0 ? choices : undefined,
            // Validate shape here; the gate owns answer type and length for its recorded request.
            freeText: typeof a.freeText === "string" ? a.freeText : undefined,
          });
        })
      : undefined;
    const surface = surfaceForContents(e.sender);
    if (!surface) return UNAUTHORIZED_FRAME;
    const accepted = await answerQuestion({
      deadlineMs: Number.MAX_SAFE_INTEGER, target: surface,
      response: wireObject({ requestId, answers, dismissed: r.dismissed === true }),
    });
    return accepted ? { ok: true } : { ok: false, error: "invalid-answer" };
  });
  return { memoryRetrievalEmbedder: memoryGraph.retrievalEmbedder };
}
