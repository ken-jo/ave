// Public chat actions share gesture tokens; mutating permission and policy operations remain internal.
import type { ConversationModelReadResult, ConversationModelRequest, ConversationModelSetResult } from "../shared/conversation-model.js";
import type { RaiseReason } from "../shared/orchestrator.js";
import type { RewindMode, RewindResult } from "../shared/code-rewind.js";
import type { TurnReviewDecisionRequest, TurnReviewResult } from "../shared/turn-change-review.js";
import type { ShellTask, ShellTaskAction, ShellTaskActionResult } from "../shared/shell-tasks.js";
import { ipcRenderer } from "electron";
import { consumeSkillMemoryOwnerInput } from "./skill-memory-input.js";
import { CHANNELS, MAIN_CHAT_GROUP_ID } from "../contract/app-contract.js";
import {
  captureUserKeyboardIntent,
  consumeUserKeyboardIntent,
  ipcUserKeyboardIntent,
} from "./gesture-intent.js";
import { hasActiveUserGesture } from "./user-activation.js";
import type {
  ChatSendInputOrigin,
  ChatSendOptions,
  ContinueAuthority,
  UserKeyboardIntentSnapshot,
} from "../shared/chat-origin.js";
import type { ChatGroupMoved, ChatNewOptions, ChatNewReply, LiveChatHistoryReply, SavedChatHistory } from "../shared/chat-history-types.js";
import type { SubAgentTranscriptRequest, SubAgentTranscriptResult } from "../shared/subagent-transcript.js";
import type { ChatSessionBulkDeleteResult, ChatSessionDeleteResult, SessionListQuery, SessionListResult } from "../shared/session-lookup.js";
import type { ChatStreamEvent } from "../lib/chat-stream-state.js";
import type { AvePreloadApi } from "../ui/renderer/types.js";
import type { ConversationInputCommand, ConversationInputReply, ConversationInputState } from "../shared/conversation-input-command.js";
import type { ChatSessionsDeletedEvent, WorkspaceRootRemovedEvent } from "../shared/app-control-events.js";

/** Every per-conversation channel names its group; see docs/design/tiled-chat-groups.md. */
/** Forward only exactly matching group labels and drop unlabelled frames; broadcasting would leak one tile's conversation into others. */
function subscribeForChatGroup<T>(
  channel: string,
  chatGroupId: string,
  handler: (payload: T) => void,
): () => void {
  const listener = (_event: unknown, payload: T) => {
    const frameGroup = (payload as { chatGroupId?: unknown }).chatGroupId;
    if (frameGroup !== chatGroupId) return;
    handler(payload);
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

// Only the isolated preload can observe a trusted dispatch. Consume it once
// during the event itself. Lingering user activation is not a copy gesture.
let transferGesture: Event | undefined;
function rememberGesture(event: Event) {
  if (!event.isTrusted) return;
  transferGesture = event;
  setTimeout(() => { if (transferGesture === event) transferGesture = undefined; }, 0);
}
globalThis.document?.addEventListener("copy", rememberGesture, true);
globalThis.document?.addEventListener("click", rememberGesture, true);

function transcriptTransfer(chatGroupId: string): import("../shared/transcript-blocks.js").Transfer {
  return async request => {
    const event = transferGesture;
    transferGesture = undefined;
    if (!event?.eventPhase || event.type !== (request.action === "copy" ? "copy" : "click")
      || !hasActiveUserGesture()) return { ok: false, error: "transfer-failed" };
    return ipcRenderer.invoke(CHANNELS.transcript.transfer, request, chatGroupId);
  };
}

function transcriptPages(chatGroupId: string): import("../shared/transcript-pages.js").TranscriptPages {
  const channels = CHANNELS.transcript;
  return {
    open: input => ipcRenderer.invoke(channels.open, input, chatGroupId),
    read: input => ipcRenderer.invoke(channels.read, input, chatGroupId),
    locate: input => ipcRenderer.invoke(channels.locate, input, chatGroupId),
    cancel: input => ipcRenderer.invoke(channels.cancel, input, chatGroupId),
    ack: input => ipcRenderer.invoke(channels.ack, input, chatGroupId),
    close: input => ipcRenderer.invoke(channels.close, input, chatGroupId),
    onChanged: handler => subscribeForChatGroup(channels.changed, chatGroupId, handler),
  };
}

function buildSurfaceForChatGroup(chatGroupId: string) {
  return {
  chatListCustomCommands: async () =>
    ipcRenderer.invoke(CHANNELS.chat.listCustomCommands, chatGroupId) as Promise<{
      commands: import("../shared/custom-command.js").CustomCommandEntry[];
    }>,
  chatGroupRelease: async () =>
    ipcRenderer.invoke(CHANNELS.chat.groupRelease, chatGroupId) as Promise<{ ok: boolean; released?: boolean; error?: string }>,
  captureUserKeyboardIntent,
  chatSend: async (
    input: string,
    attachments: unknown[] | undefined,
    inputOrigin: ChatSendInputOrigin,
    userIntent?: UserKeyboardIntentSnapshot,
    personaPromptId?: string,
    options?: ChatSendOptions,
  ) =>
    ipcRenderer.invoke(CHANNELS.chat.send, {
      input,
      attachments,
      inputOrigin,
      ...(inputOrigin === "user-keyboard" && consumeSkillMemoryOwnerInput("chat", input) ? { skillMemoryOwnerInput: true } : {}),
      ...(personaPromptId ? { personaPromptId } : {}),
      ...(options?.pluginPromptId ? { pluginPromptId: options.pluginPromptId } : {}),
      ...(options?.sendRequestId !== undefined ? { sendRequestId: options.sendRequestId } : {}),
      ...(options?.expectedSessionId !== undefined ? { expectedSessionId: options.expectedSessionId } : {}),
      ...(options?.suggested ? { suggested: true } : {}),
      ...(userIntent?.typedAddresses ? { typedAddresses: userIntent.typedAddresses } : {}),
      // One Enter gesture authorizes abort-and-send together; consume its intent once.
      ...(options?.interrupt === true ? { interrupt: true } : {}),
      ...((inputOrigin === "user-keyboard" || (inputOrigin === "app-emitted" && options?.interrupt === true))
        ? { userActivation: consumeUserKeyboardIntent(userIntent) }
        : {}),
    }, chatGroupId),
  sendRoutineRequest: (input: string, userIntent?: UserKeyboardIntentSnapshot) =>
    ipcRenderer.invoke(CHANNELS.chat.sendRoutineRequest, input, consumeUserKeyboardIntent(userIntent), chatGroupId),
  chatQueueInput: (command: ConversationInputCommand, intent?: UserKeyboardIntentSnapshot): Promise<ConversationInputReply> =>
    intent !== undefined || command.kind === "interrupt"
      ? ipcRenderer.invoke(CHANNELS.chat.queueInput, command, chatGroupId, consumeUserKeyboardIntent(intent))
      : ipcRenderer.invoke(CHANNELS.chat.queueInput, command, chatGroupId),
  chatConversationModel: async () => ipcRenderer.invoke(CHANNELS.chat.conversationModel, chatGroupId) as Promise<ConversationModelReadResult>,
  chatConversationModelSet: async (request: ConversationModelRequest) =>
    ipcRenderer.invoke(CHANNELS.chat.conversationModelSet, { ...request, intent: ipcUserKeyboardIntent() }, chatGroupId) as Promise<ConversationModelSetResult>,
  onChatConversationModelChanged: (handler: () => void) =>
    subscribeForChatGroup(CHANNELS.chat.conversationModelChanged, chatGroupId, handler),
  onChatQueueUpdated: (handler: (state: ConversationInputState) => void) =>
    subscribeForChatGroup(CHANNELS.chat.queueUpdated, chatGroupId, handler),
  // The same one-shot keyboard intent chatSend consumes; a guide without one (a queue flush) carries none, so main treats it as another principal's.
  chatGuide: async (input: string, userIntent?: UserKeyboardIntentSnapshot, appSource?: string) => ipcRenderer.invoke(CHANNELS.chat.guide, input, chatGroupId, appSource !== undefined ? {
    inputOrigin: "app-emitted", appSource,
  } : {
    inputOrigin: "user-keyboard",
    userActivation: consumeUserKeyboardIntent(userIntent),
    ...(userIntent?.typedAddresses ? { typedAddresses: userIntent.typedAddresses } : {}),
  }),
  chatNew: async (project?: { projectRoot?: string; projectName?: string }, options?: ChatNewOptions): Promise<ChatNewReply> =>
    options === undefined ? ipcRenderer.invoke(CHANNELS.chat.new, project, chatGroupId)
      : ipcRenderer.invoke(CHANNELS.chat.new, project, chatGroupId, options),
  chatSessions: async (opts?: SessionListQuery) =>
    ipcRenderer.invoke(CHANNELS.chat.sessions, opts) as Promise<SessionListResult>,
  onChatWaitsAtComputer: (handler: (state: { waiting: boolean }) => void) =>
    subscribeForChatGroup(CHANNELS.chat.waitsAtComputer, chatGroupId, handler),
  onChatGroupMoved: (handler: (moved: ChatGroupMoved) => void) => {
    const listener = (_event: unknown, moved: ChatGroupMoved) => handler(moved);
    ipcRenderer.on(CHANNELS.chat.groupMoved, listener);
    return () => ipcRenderer.removeListener(CHANNELS.chat.groupMoved, listener);
  },
  onChatSessionsChanged: (handler: () => void) => {
    const listener = () => handler();
    ipcRenderer.on(CHANNELS.chat.sessionsChanged, listener);
    return () => ipcRenderer.removeListener(CHANNELS.chat.sessionsChanged, listener);
  },
  onChatSessionsDeleted: (handler: (event: ChatSessionsDeletedEvent) => void) => {
    const listener = (_event: unknown, payload: ChatSessionsDeletedEvent) => handler(payload);
    ipcRenderer.on(CHANNELS.chat.sessionsDeleted, listener);
    return () => ipcRenderer.removeListener(CHANNELS.chat.sessionsDeleted, listener);
  },
  onWorkspaceRootRemoved: (handler: (event: WorkspaceRootRemovedEvent) => void) => {
    const listener = (_event: unknown, payload: WorkspaceRootRemovedEvent) => handler(payload);
    ipcRenderer.on(CHANNELS.workspace.rootRemoved, listener);
    return () => ipcRenderer.removeListener(CHANNELS.workspace.rootRemoved, listener);
  },
  transcriptPages: transcriptPages(chatGroupId),
  transcriptTransfer: transcriptTransfer(chatGroupId),
  chatGetHistory: async () =>
    ipcRenderer.invoke(CHANNELS.chat.getHistory, chatGroupId) as Promise<LiveChatHistoryReply>,
  chatMainActiveState: async () =>
    ipcRenderer.invoke(CHANNELS.chat.mainActiveState) as Promise<{
      mainActiveSessionId: string | null;
      mainActiveMode: "resume" | "fresh";
      updatedAt: string;
    } | null>,
  chatSessionHistory: async (sessionId: string, before?: string) =>
    ipcRenderer.invoke(CHANNELS.chat.sessionHistory, sessionId, ...(before === undefined ? [] : [before])) as Promise<SavedChatHistory>,
  // Replays re-run the user's own request, so each carries the click's single-use gesture intent; main refuses one without it.
  chatEditResend: async (messageId: string, newText: string, userIntent?: UserKeyboardIntentSnapshot) =>
    ipcRenderer.invoke(CHANNELS.chat.editResend, messageId, newText, chatGroupId, {
      inputOrigin: "user-keyboard",
      userActivation: consumeUserKeyboardIntent(userIntent),
    }),
  chatRewindTo: async (messageId: string, mode: RewindMode = "conversation") =>
    ipcRenderer.invoke(CHANNELS.chat.rewindTo, messageId, chatGroupId, mode) as Promise<RewindResult>,
  chatGetTurnReview: async (expectedSessionId: string) =>
    ipcRenderer.invoke(CHANNELS.chat.getTurnReview, expectedSessionId, chatGroupId) as Promise<TurnReviewResult>,
  // Keep or undo the latest turn's changes; resolves with the review as it is afterwards.
  chatDecideTurnReview: async (expectedSessionId: string, decision: TurnReviewDecisionRequest) =>
    ipcRenderer.invoke(CHANNELS.chat.decideTurnReview, expectedSessionId, decision, chatGroupId) as Promise<TurnReviewResult>,
  chatFork: async (messageId?: string) => ipcRenderer.invoke(CHANNELS.chat.fork, messageId, chatGroupId),
  chatContinueLastUser: async (sessionId: string, authority?: ContinueAuthority) =>
    ipcRenderer.invoke(CHANNELS.chat.continueLastUser, authority !== undefined && "branchContinuation" in authority
      ? { sessionId, branchContinuation: authority.branchContinuation }
      : { sessionId, intent: { inputOrigin: "user-keyboard", userActivation: consumeUserKeyboardIntent(authority) } },
    chatGroupId) as Promise<{ ok: boolean; error?: string }>,
  chatRetryEffort: async (opts?: { thinkingBudgetTokens?: number; enableThinking?: boolean }, userIntent?: UserKeyboardIntentSnapshot) =>
    ipcRenderer.invoke(CHANNELS.chat.retryEffort, opts, chatGroupId, {
      inputOrigin: "user-keyboard",
      userActivation: consumeUserKeyboardIntent(userIntent),
    }),
  // An explicit session id shares another conversation; omission targets the loaded one.
  chatExport: async (format: "markdown" | "json", sessionId?: string) =>
    ipcRenderer.invoke(CHANNELS.chat.export, format, sessionId),
  chatSessionUpdate: async (payload: {
    sessionId: string;
    title?: string;
    archived?: boolean;
    unread?: boolean;
  }) =>
    ipcRenderer.invoke(CHANNELS.chat.sessionUpdate, payload) as Promise<
      { ok: true } | { ok: false; error?: string }
    >,
  chatSessionDelete: async (sessionId: string) =>
    ipcRenderer.invoke(CHANNELS.chat.sessionDelete, { sessionId }) as Promise<ChatSessionDeleteResult>,
  chatSessionDeleteMany: async (sessionIds: string[]) =>
    ipcRenderer.invoke(CHANNELS.chat.sessionDelete, { sessionIds }) as Promise<ChatSessionBulkDeleteResult>,
  // Chat import remains internal even though export is on this surface.
  chatImport: async () =>
    ipcRenderer.invoke(CHANNELS.chat.import) as Promise<
      { ok: true; sessionId: string; messageCount: number } | { ok: false; error?: string; canceled?: boolean }
    >,
  chatCompact: async (focus?: string) => ipcRenderer.invoke(CHANNELS.chat.compact, chatGroupId, focus),
  chatSessionResume: async (sessionId: string, options?: { take: boolean }) => ipcRenderer.invoke(CHANNELS.chat.sessionResume, sessionId, chatGroupId, options),
  chatEnterCheckpointView: async (sessionId: string, compactNum: number) =>
    ipcRenderer.invoke(CHANNELS.chat.enterCheckpointView, { sessionId, compactNum }, chatGroupId) as Promise<
      { messageIndexAtCreation: number } | { error: string }
    >,
  chatExitCheckpointView: async () =>
    ipcRenderer.invoke(CHANNELS.chat.exitCheckpointView, chatGroupId) as Promise<{ ok: boolean }>,
  // The click's token is consumed as the request leaves, so a slow fork or load never outlives it; main keeps the result for the
  // auto-continue as a grant bound to this branch.
  chatBranchFromCheckpoint: async (sessionId: string, compactNum: number, userIntent?: UserKeyboardIntentSnapshot) =>
    ipcRenderer.invoke(CHANNELS.chat.branchFromCheckpoint, {
      sessionId, compactNum, intent: { inputOrigin: "user-keyboard", userActivation: consumeUserKeyboardIntent(userIntent) },
    }, chatGroupId) as Promise<
      {
        newSessionId: string;
        lastMessageRole: "user" | "assistant" | "tool_result" | null;
        shouldAutoContinue: boolean;
        branchContinuation?: string;
      } | { error: string }
    >,
  chatAbort: async () => ipcRenderer.invoke(CHANNELS.chat.abort, chatGroupId) as Promise<{ ok: boolean }>,
  chatListShellTasks: async (expectedSessionId: string, outputFor?: string) => ipcRenderer.invoke(CHANNELS.chat.listShellTasks, chatGroupId, expectedSessionId, outputFor) as Promise<ShellTask[]>,
  chatControlShellTask: async (expectedSessionId: string, action: ShellTaskAction, shellId?: string) =>
    ipcRenderer.invoke(CHANNELS.chat.controlShellTask, chatGroupId, expectedSessionId, action, shellId) as Promise<ShellTaskActionResult>,
  chatGetVerbatimToolResult: async (sessionId: string, toolUseId: string) =>
    ipcRenderer.invoke(CHANNELS.chat.getVerbatimToolResult, { sessionId, toolUseId }, chatGroupId) as Promise<
      { content: string; lineCount: number } | null
    >,
  chatGetSubAgentTranscript: async (opts: SubAgentTranscriptRequest) =>
    ipcRenderer.invoke(CHANNELS.chat.getSubAgentTranscript, opts, chatGroupId) as Promise<SubAgentTranscriptResult>,
  // Load the host-computed line diff of one file-tool call for its chat card.
  chatGetWriteDiff: async (sessionId: string, toolUseId: string) =>
    ipcRenderer.invoke(CHANNELS.chat.getWriteDiff, { sessionId, toolUseId }) as Promise<
      import("../shared/line-diff.js").WriteDiffRecord | null
    >,
  starredList: async () => ipcRenderer.invoke(CHANNELS.starred.list),
  starredAdd: async (entry: { sessionId?: string; messageIndex: number; role: string; text: string }) =>
    ipcRenderer.invoke(CHANNELS.starred.add, entry),
  starredRemove: async (opts: { id?: string; sessionId?: string; messageIndex?: number }) =>
    ipcRenderer.invoke(CHANNELS.starred.remove, opts),
  onChatStream: (handler: (event: ChatStreamEvent) => void) =>
    subscribeForChatGroup<ChatStreamEvent>(CHANNELS.chat.stream, chatGroupId, handler),
  // Filter provider-fallback banners by the same group label as stream frames.
  onChatFallback: (handler: (payload: { from: string; to: string; cause?: RaiseReason; streamId?: number }) => void) =>
    subscribeForChatGroup(CHANNELS.chat.fallback, chatGroupId, handler),
  listPluginCards: async () => ipcRenderer.invoke(CHANNELS.plugins.cards),
  plugins: {
    getPerfStats: async () => ipcRenderer.invoke(CHANNELS.plugins.perfStats),
  },

  getUsageRange: async (opts: Parameters<AvePreloadApi["getUsageRange"]>[0]) => ipcRenderer.invoke(CHANNELS.usage.range, opts),
  exportUsageCsv: async (rows: Array<Record<string, string | number>>) => ipcRenderer.invoke(CHANNELS.usage.exportCsv, rows),
  };
}

export function buildPublicSurface() {
  const surface = buildSurfaceForChatGroup(MAIN_CHAT_GROUP_ID);
  return {
    ...surface,
    /** Bind each tile's surface once so downstream calls cannot address another conversation. */
    chatGroup: (chatGroupId: string) => buildSurfaceForChatGroup(chatGroupId),
  } satisfies Partial<AvePreloadApi>;
}
