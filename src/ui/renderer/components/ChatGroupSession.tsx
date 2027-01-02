import { isChatNewResetUnavailable, type LiveChatHistory } from "../../../shared/chat-history-types.js";
import type { ChatMessageRevealRequest } from "../hooks/use-chat-scroll.js";
import { AnswerStoppingContext } from "./AssistantCard.js";
import type { SideChatOpenRequest } from "./SideChatView.js";
import type { RewindMode } from "../../../shared/code-rewind.js";
import type { ActiveChatModel } from "../../../shared/active-chat-model.js";
import type { UserKeyboardIntentSnapshot } from "../../../shared/chat-origin.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { getRefusedDrafts, subscribeToRefusedDrafts, takeRefusedDraft } from "../state/refused-conversation-drafts.js";
import { isComposerDraftEmpty, parkComposerDraft, offerComposerText as offerComposerTextTo } from "../state/composer-draft-store.js";
import type { ResolvedOutputTokenLimit, RouteInputModalities } from "../../../shared/context-budget.js";
import type { ModelPricingRoute } from "../../../shared/model-pricing.js";
import { GalleryVerticalEnd, PanelRightClose, PanelRightOpen } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { HoldWhileClosing } from "../../../components/ui/dialog.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../components/ui/tooltip.js";
import { TEST_IDS } from "../../../shared/test-ids.js";
import { useTranslation } from "../../../i18n/react.js";
import { sessionDisplayTitle } from "../../../shared/suggestions-session.js";
import { ConversationModelContext, useConversationEnvironment, useConversationModel } from "../hooks/use-conversation-model.js";
import { ChatContextProvider, type ChatContextValue } from "../context/ChatContext.js";
import { ChatView } from "../ChatView.js";
import type { ComposerHandle } from "./Composer.js";
import { defaultProjectFromProjects, findWorkspaceProject, projectIdentityFromPayload } from "../../../shared/project-identity.js";
import { chatGroupApi } from "./PaneFrame.js";
import { holdNewChatFocus } from "./new-chat-focus-hold.js";
import {
  parksConversationTurn,
  sessionOwnedBy,
  tileDrawsSession,
  useRegisterChatGroupSession,
  type ChatGroupSessionRegistry,
  type NewChatOpening,
  type NewChatOptions,
  type PendingAnswers,
  type SideChatSurface,
} from "./chat-group-session-registry.js";
import { CoveredConversationApprovalDock } from "./permissions/ApprovalDock.js";
import { PendingAnswerDot } from "./PendingAnswerDot.js";
import { QuestionOverlay } from "./QuestionOverlay.js";
import { useApprovalSurface } from "../hooks/use-approval.js";
import { useTranscriptView } from "../state/transcript-view.js";
import { useChatState } from "../hooks/use-chat-state.js";
import { useChatStatusIndicators } from "../hooks/use-chat-status-indicators.js";
import { useContextBudget } from "../hooks/use-context-budget.js";
import { useCostEstimate } from "../hooks/use-cost-estimate.js";
import { useCurrentSession } from "../hooks/use-sessions.js";
import { MAIN_CHAT_GROUP_ID } from "../../../contract/app-contract.js";
import { isSecondaryMainWindow } from "../utils/main-window-role.js";
import { useSessionComposerDraft } from "../hooks/use-composer-draft.js";
import { formatAppMessageEnvelope } from "../../../shared/mcp-app-message-source.js";
import { useSendMessage, type HandleAskRefFn } from "../hooks/use-send-message.js";
import { useAttachmentReclaim } from "../hooks/use-attachment-reclaim.js";
import { useStatusNotices, type ToastItem } from "../hooks/use-status-bar.js";
import { DEFAULT_TOAST_TTL_MS } from "../constants.js";
import { useWorkflowTools } from "../hooks/use-workflow-tools.js";
import { buildChatGroupActions } from "./PaneFrame.js";
import { composeOutgoing as composeOutgoingUtil, type ComposedOutgoing } from "../utils/compose.js";
import type { ImageTokenRoute } from "../../../shared/multimodal-token-estimate.js";
import { formatIpcError } from "../format-ipc-error.js";
import { HEADER_BUTTON_CLASS } from "./PaneFrame.js";
import { McpPromptArgsDialog } from "../dialogs/McpPromptArgsDialog.js";
import { AgentPluginPromptArgsDialog } from "../dialogs/AgentPluginPromptArgsDialog.js";
import { formatAgentPluginTemplatePrompt, type AgentPluginTemplatePrompt } from "../../../shared/agent-plugin-prompt.js";
import type { AveApi } from "../types.js";
import type { Attachment } from "../types/attachments.js";
import type { McpPromptEntry } from "./slash-picker-data.js";
import type { LLMVendor } from "../../../shared/llm-vendor-defaults.js";
import { requestModelPicker } from "../utils/model-picker-request.js";
import type { SubscriptionRuntimeUiPolicy } from "../utils/subscription-runtime-ui-policy.js";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import type { ProcessingDisplayLevel } from "../../../shared/processing-display-level.js";
import type { MemoryFixTarget } from "./MemoryFixCard.js";
import { ScheduleChatChip } from "./schedule/ScheduleChatChip.js";
import { getAccessibilitySignalEngine, TurnSignalTracker } from "../accessibility-signal-engine.js";
import { GuideReplyShownContext } from "../onboarding/GuideShownMark.js";
import { notifyWorkspaceFilesChanged, notifyWorkspaceFilesChangedByStream } from "../utils/workspace-files-signal.js";

/**
 * Everything a tile needs that is NOT its own conversation.
 *
 * These describe the window — which model is configured, which plugins are
 * installed, which project is open, what the session list holds — and are the
 * same for every tile. They arrive as one object rather than fifty props
 * because a tile is rendered in a loop: threading them individually would put
 * fifty lines at every call site and make adding one a change in two places.
 */
export interface ChatGroupEnvironment {
  // model + readiness
  llmVendor: LLMVendor;
  llmModel: string;
  /** The active route's context window, resolved once off the settings snapshot (`resolveContextWindowForRoute`). The same
   * number the engine budgets compaction against, so the ring and the compaction threshold agree. */
  llmContextWindow: number;
  /** The active route's prompt cap below the window, when one is stated (`resolveContextWindowForRoute(...).inputLimit`). */
  llmInputLimit?: number;
  autoCompactEnabled?: boolean;
  /** The active route's endpoint and its own price report, for the pre-send estimate. */
  llmRoutePricing?: ModelPricingRoute;
  /** The active route's input modalities, for the image gate; `undefined` until settings have resolved. */
  llmRouteModalities: RouteInputModalities | undefined;
  /** How the model chat sends to counts images, subscription runtimes included (`UseSettingsResult.llmImageTokenRoute`). */
  llmImageTokenRoute: ImageTokenRoute;
  settingsLoaded: boolean;
  subscriptionRuntimeSelected: boolean;
  subscriptionRuntimePolicy: SubscriptionRuntimeUiPolicy;
  subscriptionImageAttachmentProvider: ChatContextValue["subscriptionImageAttachmentProvider"];
  subscriptionFileAttachmentProvider: ChatContextValue["subscriptionFileAttachmentProvider"];
  subscriptionUnavailableProvider: ChatContextValue["subscriptionUnavailableProvider"];
  subscriptionPendingProvider: ChatContextValue["subscriptionPendingProvider"];
  apiUsageProjectionAvailable: boolean;
  chatReasoningAvailable: boolean;
  effectiveLlmReady: boolean | null;
  chatReadyWithoutApiKey: boolean;
  /** Main's active chat model; `kind: "none"` blocks the send (see `useSendMessage`). */
  activeChatModel: ActiveChatModel | null;
  checkApiKey: () => Promise<boolean>;
  onOpenSettings: (tab?: string) => void;
  /** Open the memory panel searching for this text. */
  onOpenMemory: (query: string) => void;
  /** Open the schedule panel on this item (the header chip's 스케줄에서 보기 and 시각·프롬프트 편집). */
  onOpenRoutine: (routineId: string) => void;
  /** The active route's effective output limit and who set it (`resolveContextWindowForRoute(...).output`). */
  maxOutputTokens: number;
  maxOutputTokensSource: ResolvedOutputTokenLimit["effectiveSource"];

  // composer configuration
  rolePresets: ChatContextValue["rolePresets"];
  activePreset: ChatContextValue["activePreset"];
  activePresetId: ChatContextValue["activePresetId"];
  setActivePresetId: ChatContextValue["setActivePresetId"];
  enableThinkingChat: boolean;
  toggleThinking: ChatContextValue["toggleThinking"];
  processingDisplayLevel: ProcessingDisplayLevel;
  busyEnterMode?: "steer" | "queue";

  // the window's conversation list and stars
  refreshSessions: (reason?: "mount") => void | Promise<void>;
  /** A stored side chat a sidebar row asked for, or text a folder view asked a side chat to attach, naming the tile that must
   * show it. Every tile is handed the same request and only the one it names acts — the panel that draws a side chat is one
   * conversation's own column. */
  sideChatOpenRequest?: SideChatOpenRequest | null;
  /** Bring a chat group forward, including one a narrow canvas has folded away. Returns whether focus moved. */
  focusChatGroup: (chatGroupId: string) => boolean;
  onReturnToConversation: (chatGroupId: string) => void;
  /** Where the attention dot goes, decided once by the window. A tile reads its own side chat's verdict from here rather than
   * deciding for itself, so the panel toggle, the panel's tab and the sidebar row agree. */
  pendingAnswers: PendingAnswers;
  sessionsById: ReadonlyMap<string, { title: string }>;
  isSessionStarred: (sessionId: string) => boolean;
  handleToggleSessionStar: (sessionId: string, title?: string) => Promise<void>;
  starredMessages: ReadonlyMap<string, ReadonlyMap<number, string>>;
  starredToggle: (
    entryIdx: number,
    entries: ChatEntry[],
    sessionId: string,
  ) => void;

  // search lives in the window because the panel does; it reads the FOCUSED tile's transcript, which is the one on screen.
  search: Pick<ChatContextValue,
    | "searchOpen" | "searchQuery" | "searchCase" | "searchMatches" | "searchMatchSet"
    | "searchIdx" | "searchHighlight" | "searchChangeQuery" | "searchToggleCase"
    | "searchNext" | "searchPrev" | "searchCloseOverlay" | "searchToggleOverlay">;

  /** Export takes an explicit session id, so it is the window's to own. */
  onExport: (format: "markdown" | "json", sessionId?: string) => Promise<void>;
  onImport: () => Promise<string | null>;

  // window chrome the tile hands work back to
  plugins: React.ComponentProps<typeof ChatView>["plugins"];
  onSelectPlugin: (key: string) => void;
  onOpenApprovalQueue: () => void;
  commandActions: React.ComponentProps<typeof ChatView>["commandActions"];
  slashPickerOpen: boolean;
  onSlashPickerOpenChange: Dispatch<SetStateAction<boolean>>;
  approvalSentenceInterceptSubmit: React.ComponentProps<typeof ChatView>["approvalSentenceInterceptSubmit"];

  // project binding
  activeProject: React.ComponentProps<typeof ChatView>["activeProject"];
  /** The project a group adopted for New Chat was asked to start under, by group id. A tile listed here hydrates its fresh
   * conversation under that project instead of the window's. */
  workspaceProjects: React.ComponentProps<typeof ChatView>["workspaceProjects"];
  projectName: React.ComponentProps<typeof ChatView>["projectName"];
  onNewChatForProject: React.ComponentProps<typeof ChatView>["onNewChatForProject"];
  onProjectError: React.ComponentProps<typeof ChatView>["onProjectError"];
}

/** A conversation that is open on `computer`, null for the computer Ave itself runs on. */
export interface HeldConversation { sessionId: string; computer: string | null }

export interface CreatedChat {
  history: LiveChatHistory;
  opening?: NewChatOpening;
}

export interface ChatGroupSessionProps {
  /** The conversation this tile showed until another computer took it. */
  takenConversation?: HeldConversation;
  createdChat?: CreatedChat;
  newChatDeparturePending?: boolean;
  newChatNotice?: React.ComponentProps<typeof ChatView>["newChatNotice"];
  isNewChatDepartureLocked?: (groupId: string) => boolean;
  newChatFocus?: {
    sessionId: string; canFocus: () => boolean; onFocused: () => void; onUnavailable: () => void;
  };
  revealMessage?: ChatMessageRevealRequest | null;
  onMessageRevealHandled?: (nonce: number) => void;
  chatGroupId: string;
  /** The window's api. The tile binds its own group view of it. */
  api: AveApi;
  registry: ChatGroupSessionRegistry;
  env: ChatGroupEnvironment;
  /** The frame chrome this tile renders inside, given the tile's own actions. */
  children: (frame: {
    actions: ReturnType<typeof buildChatGroupActions>;
    /**
     * The work-panel toggle, for the frame's trailing cluster.
     *
     * The panel is per-CONVERSATION — it shows what THIS conversation is doing
     * — so a window-level toggle could only ever be right for one of the panes
     * on screen. It is built here, where the conversation's open state and the
     * call that flips it already live, rather than passed in as two more props
     * for the frame to assemble.
     */
    trailing: ReactNode;
    /** Beside the title: the chip for the schedule items connected to this conversation. */
    titleAccessory: ReactNode;
    content: ReactNode;
    /**
     * This conversation's approval and question cards while the pane shows
     * something else — for the routed frame's settle slot. `null` while the
     * conversation is drawn (the cards are over its composer) and while the
     * pane is not drawn at all (nothing to put them in).
     */
    settle: ReactNode;
    /** This tile's session — the frame titles itself by its OWN conversation, not the focused one, or four tiles would all wear
     * the same name. */
    currentSessionId: string;
  }) => ReactNode;
  panelOpen: boolean;
  thumbnailOpen: boolean;
  onThumbnailOpenChange: (open: boolean) => void;
  /** Is this the tile the window is focused on? It adopts cards no tile holds. */
  focused: boolean;
  /** The view is not drawing this tile. It stays mounted so its conversation's turn keeps its stream subscription, its
   * streaming flag and its stop control — but it must claim nothing the user has to see. */
  hidden: boolean;
  /**
   * The TREE is not drawing this pane — another tile has its box. One of the
   * two reasons `hidden` can be true, published on its own because every card
   * belongs to the PANE: a pane routed to a view is still drawn, and draws its
   * conversation's cards in its frame's settle slot and its overlay cards in
   * its frame's lane. Only a pane the tree hides draws nothing.
   */
  paneHidden: boolean;
  onSidePanelOpenChange: (open: boolean) => void;
}

/**
 * ONE tile's conversation.
 *
 * Every hook here is keyed on the tile's group-bound api, so mounting this
 * twice gives two conversations that stream at the same time without either
 * seeing the other's transcript. That is the whole reason the chat state moved
 * out of App: App is the window, and a window cannot hold four transcripts in
 * one set of variables.
 */
/** How many times a turn's frames re-read the conversation list for a conversation it does not show yet. */
const MID_TURN_LIST_READS = 3;

export function ChatGroupSession({
  chatGroupId, api: windowApi, registry, env, children, panelOpen, focused, hidden,
  paneHidden, takenConversation, createdChat, newChatDeparturePending = false, newChatNotice, isNewChatDepartureLocked, newChatFocus, onSidePanelOpenChange, thumbnailOpen, onThumbnailOpenChange, revealMessage, onMessageRevealHandled,
}: ChatGroupSessionProps) {
  const { t } = useTranslation();

  const api = useMemo(() => chatGroupApi(windowApi, chatGroupId), [windowApi, chatGroupId]);
  const approvals = useApprovalSurface();
  const freshSource = env.activeProject;
  const freshTileProject = useMemo(
    () => (freshSource && !freshSource.isDefault
      ? { projectRoot: freshSource.projectRoot, projectName: freshSource.projectName }
      : undefined),
    [freshSource],
  );
  const onProjectError = env.onProjectError;
  const [bindingNotice, setBindingNotice] = useState<ToastItem | null>(null);
  const [heldElsewhere, setHeldElsewhere] = useState<HeldConversation | null>(takenConversation ?? null);
  const [waitsAtComputer, setWaitsAtComputer] = useState(false);
  useEffect(() => api.onChatWaitsAtComputer?.(({ waiting }) => setWaitsAtComputer(waiting)), [api]);
  const reportHeldElsewhere = useCallback((sessionId: string, computer: string) => setHeldElsewhere({ sessionId, computer }), []);
  const reportChatNewRefused = useCallback((error: string, retry?: () => void) => {
    if (!retry) {
      onProjectError?.("new-chat", error);
      return;
    }
    setBindingNotice({
      id: "chat-binding-refusal", severity: "error", expiresAt: Infinity,
      message: formatIpcError(error, undefined),
      action: { label: t("app.newChatRetryVerification"), run: () => { setBindingNotice(null); retry(); } },
    });
  }, [onProjectError, t]);

  const [savedDetailsCopy, setSavedDetailsCopy] = useState<{ sessionId: string; toast: ToastItem } | null>(null);
  const reportSavedDetailsCopied = useCallback((sessionId: string, path: string) => setSavedDetailsCopy({ sessionId, toast: {
    id: "chat-saved-details-copied", severity: "warning", expiresAt: Infinity, message: t("app.sessionDetailsCopied", { path }),
  } }), [t]);

  // The tile's conversation, readable by the sub-agent frame filter before useCurrentSession (below) has run this render.
  const currentSessionIdRef = useRef("");
  // Sessions of the sub-agents THIS tile spawned. A child runs its own session,
  // so anything it sends window-wide (a question card, its own frames) names an
  // id that is not the tile's — without this the child's card belongs to no
  // tile and is dropped by every one of them.
  const ownedChildSessionIdsRef = useRef<ReadonlySet<string>>(new Set());
  const ownsSession = useCallback(
    (sessionId: string) =>
      sessionOwnedBy(currentSessionIdRef.current, ownedChildSessionIdsRef.current, sessionId),
    [],
  );
  const focusedRef = useRef(focused);
  // A window-wide card whose session no surface holds — a routine's, a
  // background agent's after its parent tile moved on — is adopted here
  // rather than dropped by every tile at once. `readTiles` is read at
  // delivery time, not subscribed to: the answer must reflect the window as it
  // is when the card arrives, and this predicate must stay referentially
  // stable or the channel resubscribes and loses in-flight events.
  const drawsSession = useCallback(
    (sessionId: string) => {
      const owned = ownsSession(sessionId);
      // The side view claims its session before its rendered surface reaches the registry, so a first-turn question must not be
      // adopted here.
      if (!owned && approvals.claims.ownerOf(sessionId) !== null) return false;
      return tileDrawsSession({
        tiles: registry.readTiles(),
        sessionId,
        owned,
        focused: focusedRef.current,
      });
    },
    [approvals.claims, registry, ownsSession],
  );
  const {
    askQuestions, subAgentSpawns, loadedSkills,
    dismissAskQuestion, resetForNewSession, restoreSubAgentSpawns,
  } = useWorkflowTools(api, { ownsSession, drawsSession });
  useLayoutEffect(() => {
    focusedRef.current = focused;
  }, [focused]);
  // What the side chat beside this conversation is holding, as it reports it. `shown` is combined here with what only the
  // tile knows — whether its panel is open and its conversation drawn — before the window reads it.
  const [sideChatSurface, setSideChatSurface] = useState<SideChatSurface | null>(null);
  const [columnsVisibility, setColumnsVisibility] = useState({ thumbnailHiddenForWidth: false, panelHiddenForWidth: false });
  const sideChat = useMemo<SideChatSurface | null>(
    () => (sideChatSurface === null
      ? null
      : { ...sideChatSurface, shown: sideChatSurface.shown && panelOpen && !columnsVisibility.panelHiddenForWidth && !hidden }),
    [sideChatSurface, panelOpen, columnsVisibility.panelHiddenForWidth, hidden],
  );
  const ownedChildSessionIds = useMemo(
    () => new Set(
      subAgentSpawns
        .map((spawn) => spawn.childSessionId)
        .filter((childSessionId): childSessionId is string => Boolean(childSessionId)),
    ),
    [subAgentSpawns],
  );
  // Same commit-time discipline as the session id below: the listener reads the ref from an IPC callback, so it must never
  // see a render that was discarded.
  useLayoutEffect(() => {
    ownedChildSessionIdsRef.current = ownedChildSessionIds;
  }, [ownedChildSessionIds]);

  // This tile's own notice queue, drawn in its composer dock. Everything
  // pushed here is about THIS conversation — an attachment the composer
  // refused, a provider swap mid-turn, a pre-turn compaction — so it is held
  // by the tile and can never appear in the tile beside it. The window's news
  // (host notifications and installs) stays in the notices history; see `useWindowNotices`.
  const {
    persistent: tileNoticePersistent, visibleToast: tileNoticeVisible, pendingCount: tileNoticePending,
    pushToast: pushTileNotice, upsertToast: upsertTileNotice, removeToast: removeTileNotice,
    upsertPersistent: upsertTilePersistent, removePersistent: removeTilePersistent,
    setCovered: setTileNoticesCovered, dropWithConversation: dropTileNoticeWithConversation,
  } = useStatusNotices();
  const announceProviderFallback = useCallback((message: string) => {
    // One stable id: a second swap in the same turn replaces the notice instead of queueing behind the first.
    upsertTileNotice("provider-fallback", { severity: "warning", message, ttlMs: DEFAULT_TOAST_TTL_MS });
  }, [upsertTileNotice]);

  // The viewport owns live selections and edits. Ask it again when a pending page arrives.
  const historyProtection = useRef<(() => boolean) | null>(null);
  const historyOptions = useMemo(() => ({
    hidden, protected: () => historyProtection.current?.() ?? true,
  }), [hidden]);
  const {
    entries, streaming, isStreaming, ownStreamId, isCompacting, compactTriggerSource, isRecoveryExhausted,
    beginStreamingRequest, finishStreamingRequest, captureHostStreamOwnership, markLastAssistantInterrupted, unmarkLastAssistantInterrupted,
    editBusy,
    handleEditSave, retireEdit, handleRetryEffort, handleContinueFromLastUser,
    flushStreamingText, resetStreamAccumulators, setErrorWithThought, handleCompactCommand,
    clearForNewChat, appendUserEntry, dropUserEntry, appendSystemEntry,
    applyInitialSession, applyLoadedSession, truncateToEntry,
    earlierMessages, laterMessages, resetHistoryPage, cancelHistoryRead, resumeProgress,
  } = useChatState(api, announceProviderFallback, createdChat?.history, historyOptions);

  // What this tile's composer dock draws above the composer, built once per change of the queue so the memoized view below
  // is not re-rendered by a fresh object every turn of this component.
  const tileStatusBar = useMemo(() => ({
    persistent: tileNoticePersistent,
    visibleToast: tileNoticeVisible,
    pendingCount: tileNoticePending,
    onToastDismiss: (toast: { id: string }) => removeTileNotice(toast.id),
  }), [tileNoticePersistent, tileNoticeVisible, tileNoticePending, removeTileNotice]);

  const chatEndRef = useRef<HTMLDivElement>(null);
  const unsentQueueInputReader = useRef<(() => boolean) | null>(null);
  const sendSuggestionRef = useRef<((text: string) => Promise<boolean>) | null>(null);
  const pendingAttachments = useRef(0);
  const attachmentNCounter = useRef(0);

  // Forward-ref cycle bridge — the TILE owns this ref: use-send-message writes
  // it each render and this tile's MCP-prompt path reads it. Keeping it per
  // tile is what stops an unfocused tile's prompt from starting a turn in the
  // focused tile's conversation.
  const handleAskRef = useRef<HandleAskRefFn>(async () => { /* populated below */ });

  const {
    currentSessionId, currentSessionKind, currentSessionTitle: storedSessionTitle, currentSessionProject,
    sessionChangePending, openingSession, isSessionChangePending, invalidateSession, runSessionChange, reconcileHeldSession, getAppliedSessionId, getSessionReadToken,
    handleLoadSession: sessionLoad, handleFork: sessionFork,
  } = useCurrentSession(api, {
    resetHistoryPage,
    cancelHistoryRead,
    applyInitialSession,
    applyLoadedSession,
    onLoadedSession: resetForNewSession,
    restoreSubAgents: restoreSubAgentSpawns,
    onSessionsChanged: env.refreshSessions,
    // Only the primary window's primary tile resumes the window-active conversation; a secondary window's first tile is a
    // conversation of its own.
    resumeWindowActiveSession: chatGroupId === MAIN_CHAT_GROUP_ID && !isSecondaryMainWindow(),
    initialHistory: createdChat?.history,
    freshProject: freshTileProject,
    onChatNewRefused: reportChatNewRefused,
    onSavedDetailsCopied: reportSavedDetailsCopied,
    focusSessionHolder: env.focusChatGroup,
    onHeldElsewhere: reportHeldElsewhere,
  });
  const conversationModel = useConversationModel(api, currentSessionId);
  // What the composer shows and measures by: the conversation's own model where it has one, else the window's.
  const chatEnv = useConversationEnvironment(api, env, conversationModel);
  // The tile's own conversation decides the project its panels read files from (plan D1): the window's selection only stands
  // in until the tile holds a conversation. A conversation without a root belongs to the 기본 프로젝트.
  const conversationProject = useMemo(() => {
    if (!currentSessionId) return env.activeProject;
    const projects = env.workspaceProjects ?? [];
    const root = currentSessionProject.projectRoot;
    if (!root) return defaultProjectFromProjects(projects) ?? env.activeProject;
    return findWorkspaceProject(projects, root) ?? projectIdentityFromPayload(currentSessionProject);
  }, [currentSessionId, currentSessionProject, env.activeProject, env.workspaceProjects]);

  // The Suggestions conversation is named from the catalog by its id, in the language in use now — never by a stored title.
  const currentSessionTitle = sessionDisplayTitle(currentSessionId, storedSessionTitle, t);
  // Written at commit, not in render: a render may be thrown away, and the frame listener (subscribed in an effect) must not
  // read a session this tile never showed. Layout timing keeps it ahead of any IPC callback.
  useLayoutEffect(() => {
    currentSessionIdRef.current = currentSessionId;
  }, [currentSessionId]);
  dropTileNoticeWithConversation("provider-fallback", currentSessionId);

  const initialOpening = useRef(createdChat?.opening);
  const opening = initialOpening.current;
  const initialDraftOpening = opening && !("insertion" in opening)
    ? { sessionId: currentSessionId, text: opening.draft, appSource: opening.appSource }
    : undefined;
  const {
    draft: composerDraft, draftRef: composerDraftRef, setDraft: setComposerDraft, setQuestion,
    stageAppMessage, acceptPendingAppDraft, dismissPendingAppDraft,
    attachments, attachmentsRef, setAttachments, draftCarryFromRef, newChatDraftRef,
  } = useSessionComposerDraft(currentSessionId, undefined, initialDraftOpening);
  const question = composerDraft.text;
  // The memory a "Ave 에게 고치기" chat was opened for, shown above that conversation's composer until it is sent.
  const [memoryFix, setMemoryFix] = useState<{ sessionId: string; memory: MemoryFixTarget } | null>(null);
  useLayoutEffect(() => {
    const firstOpening = initialOpening.current;
    initialOpening.current = undefined;
    if (firstOpening && "insertion" in firstOpening) {
      setNewChatInsertion({ sessionId: currentSessionId, insertion: firstOpening.insertion });
    } else if (firstOpening?.fixMemory) {
      setMemoryFix({ sessionId: currentSessionId, memory: firstOpening.fixMemory });
    }
  }, [currentSessionId]);
  const composerRef = useRef<ComposerHandle | null>(null);
  const resetInputRef = useRef<"sealed" | "draft" | null>(null);
  const stagedAppDraftRef = useRef<{ text: string; source?: string } | null>(null);
  const isDepartureLocked = useCallback(() => isNewChatDepartureLocked?.(chatGroupId) === true, [chatGroupId, isNewChatDepartureLocked]);
  const isInputLocked = useCallback(() => resetInputRef.current === "sealed"
    || (resetInputRef.current !== "draft" && isDepartureLocked()), [isDepartureLocked]);
  const isSubmitLocked = useCallback(() => isInputLocked() || isSessionChangePending(), [isInputLocked, isSessionChangePending]);
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const trackStaging = useCallback(async <T,>(stage: (canCommit: () => boolean) => Promise<T>): Promise<T> => {
    const sessionId = getAppliedSessionId();
    ++pendingAttachments.current;
    try {
      return await stage(() => mountedRef.current && sessionId === getAppliedSessionId());
    } finally {
      --pendingAttachments.current;
    }
  }, [getAppliedSessionId]);
  // The New Chat that just took focus holds it for a moment, so a second click of a double-click that lands on nothing
  // cannot drop it (new-chat-focus-hold.ts). It outlives the request below, which settles as soon as focus arrives.
  const newChatFocusHold = useRef<(() => void) | null>(null);
  const newChatFocusTarget = useRef({ focused, hidden, sessionId: currentSessionId });
  // Declared before the effect that reads it, so the same commit updates it first.
  useLayoutEffect(() => {
    newChatFocusTarget.current = { focused, hidden, sessionId: currentSessionId };
  }, [currentSessionId, focused, hidden]);
  useEffect(() => () => {
    newChatFocusHold.current?.();
    newChatFocusHold.current = null;
  }, []);
  useLayoutEffect(() => {
    if (!newChatFocus) return;
    newChatFocusHold.current?.();
    newChatFocusHold.current = null;
    const textarea = composerRef.current?.textarea();
    if (!focused || hidden || sessionChangePending || currentSessionId !== newChatFocus.sessionId
      || !textarea || textarea.disabled || !newChatFocus.canFocus()) {
      newChatFocus.onUnavailable();
      return;
    }
    textarea.focus({ preventScroll: true });
    if (textarea.ownerDocument.activeElement !== textarea) {
      newChatFocus.onUnavailable();
      return;
    }
    const { sessionId } = newChatFocus;
    newChatFocusHold.current = holdNewChatFocus(textarea, {
      canRestore: () => {
        const target = newChatFocusTarget.current;
        return target.focused && !target.hidden && target.sessionId === sessionId
          && composerRef.current?.textarea() === textarea;
      },
      // The transcript log ends with `chatEndRef`: a press in it may start a text selection, which the hold must not undo.
      pressReleasesWithin: () => chatEndRef.current?.closest('[role="log"]'),
    });
    newChatFocus.onFocused();
  }, [currentSessionId, focused, hidden, newChatFocus, sessionChangePending]);

  const composeOutgoing = useCallback(
    (raw: string, sent: Attachment[] = attachments) =>
      composeOutgoingUtil({ raw, activePreset: env.activePreset, attachments: sent }),
    [env.activePreset, attachments],
  );
  // This is the same trimmed draft the send path composes. Both pre-send surfaces consume it, so pasted text, file paths,
  // resource text parts, and images cannot drift from the actual user payload.
  const composedDraft = useMemo<ComposedOutgoing>(() => {
    const trimmedQuestion = question.trim();
    return trimmedQuestion.length > 0
      ? composeOutgoing(trimmedQuestion)
      : { text: "", attachments: [] };
  }, [question, composeOutgoing]);
  const { costEstimate, costBadgeClass, draftTokenEstimate } = useCostEstimate({
    entries,
    draft: composedDraft,
    llmVendor: chatEnv.subscriptionRuntimeSelected ? undefined : chatEnv.llmVendor,
    llmModel: chatEnv.subscriptionRuntimeSelected ? undefined : chatEnv.llmModel,
    imageRoute: chatEnv.llmImageTokenRoute,
    ...(chatEnv.subscriptionRuntimeSelected || chatEnv.llmRoutePricing === undefined ? {} : { pricingRoute: chatEnv.llmRoutePricing }),
    maxOutputTokens: chatEnv.maxOutputTokens,
    outputLimitSource: chatEnv.maxOutputTokensSource,
    enabled: chatEnv.apiUsageProjectionAvailable,
  });

  const { usedTokens, contextBudget, effectiveBudget, contextOverflowPct, tpmLimit, tpmPct, isTpmOverflow } =
    useContextBudget({
      entries,
      contextWindow: chatEnv.llmContextWindow,
      ...(chatEnv.llmInputLimit !== undefined ? { inputLimit: chatEnv.llmInputLimit } : {}),
      llmVendor: chatEnv.subscriptionRuntimeSelected ? undefined : chatEnv.llmVendor,
      llmModel: chatEnv.subscriptionRuntimeSelected ? undefined : chatEnv.llmModel,
      draftTokenEstimate,
      enabled: chatEnv.apiUsageProjectionAvailable,
    });

  // An interrupting send is the user's own stop of the running turn: that turn's closing frames stay silent, unless the host
  // refuses the send and the turn goes on.
  const turnSignalTracker = useMemo(() => new TurnSignalTracker(chatGroupId), [chatGroupId]);
  const markInterruptedBySend = useCallback(() => {
    turnSignalTracker.noteUserStop();
    markLastAssistantInterrupted();
  }, [turnSignalTracker, markLastAssistantInterrupted]);
  const unmarkInterruptedBySend = useCallback(() => {
    turnSignalTracker.clearUserStop();
    unmarkLastAssistantInterrupted();
  }, [turnSignalTracker, unmarkLastAssistantInterrupted]);
  const handleQueueInterrupt = useCallback((state: "requested" | "refused") => {
    if (state === "requested") markInterruptedBySend();
    else unmarkInterruptedBySend();
  }, [markInterruptedBySend, unmarkInterruptedBySend]);
  const canSend = useCallback(
    () => Boolean(currentSessionId) && !isInputLocked() && currentSessionId === currentSessionIdRef.current && !isSessionChangePending(currentSessionId),
    [currentSessionId, isSessionChangePending, isInputLocked],
  );
  const onChooseModel = useCallback(() => { requestModelPicker(currentSessionId); }, [currentSessionId]);
  const { handleAsk: sendMessage } = useSendMessage({
    api, t, streaming, currentSessionId, currentSessionIdRef, canSend, checkApiKey: env.checkApiKey, composeOutgoing,
    appendUserEntry, dropUserEntry, resetStreamAccumulators,
    beginStreamingRequest, finishStreamingRequest, captureHostStreamOwnership,
    markLastAssistantInterrupted: markInterruptedBySend, unmarkLastAssistantInterrupted: unmarkInterruptedBySend,
    appendSystemEntry, setErrorWithThought, handleCompactCommand, sessionLoad, applyLoadedSession,
    refreshSessions: env.refreshSessions, attachments, setAttachments,
    llmVendor: chatEnv.llmVendor, llmModel: chatEnv.llmModel, llmRouteModalities: chatEnv.llmRouteModalities,
    llmReadyWithoutApiKey: chatEnv.chatReadyWithoutApiKey,
    activeChatModel: chatEnv.activeChatModel,
    settingsReady: env.settingsLoaded,
    subscriptionRuntimePolicy: chatEnv.subscriptionRuntimePolicy,
    onOpenSettings: env.onOpenSettings, onChooseModel, setQuestion, handleAskRef,
  });
  // A send empties the composer before main answers, and a refused one puts the draft back: what the attachments hold in
  // main is given back only once the send has settled without them returning.
  const { holdDuring: holdAttachmentsDuring } = useAttachmentReclaim(attachments);
  const handleAsk = useCallback<typeof sendMessage>(
    (...args) => holdAttachmentsDuring(sendMessage(...args)),
    [holdAttachmentsDuring, sendMessage],
  );

  const [newChatInsertion, setNewChatInsertion] = useState<{
    sessionId: string;
    insertion: Extract<NewChatOpening, { insertion: unknown }>["insertion"];
  } | null>(null);
  useEffect(() => {
    if (!newChatInsertion || sessionChangePending) return;
    const { sessionId, insertion } = newChatInsertion;
    setNewChatInsertion(null);
    if (currentSessionId !== sessionId || streaming) {
      insertion.onRefused();
      return;
    }
    // The committed render supplies this session's send callback and expected session ID.
    void handleAsk(insertion.prompt, insertion.mode, undefined, {
      onAccepted: insertion.onAccepted,
      onRefused: insertion.onRefused,
      preserveComposer: true,
    });
  }, [newChatInsertion, sessionChangePending, currentSessionId, streaming, handleAsk]);

  useChatStatusIndicators({
    t, isCompacting, compactTriggerSource, isRecoveryExhausted,
    statusUpsertPersistent: upsertTilePersistent,
    statusRemovePersistent: removeTilePersistent,
  });

  const handleLoadSession = useCallback(async (sessionId: string) => {
    const loaded = await sessionLoad(sessionId, applyLoadedSession);
    if (loaded) setHeldElsewhere(null);
    return loaded;
  }, [sessionLoad, applyLoadedSession]);
  // Whoever goes on in this tile does not want the other conversation here.
  useEffect(() => { if (streaming) setHeldElsewhere(null); }, [streaming]);
  // Sent from here while the conversation went to another computer: it was not taken there, and this tile's composer has it again.
  const takenSessionId = takenConversation?.sessionId ?? "";
  const unsent = useSyncExternalStore(subscribeToRefusedDrafts, () => getRefusedDrafts(takenSessionId));
  const [notSent, setNotSent] = useState(false);
  useEffect(() => {
    const [next] = unsent;
    if (!next || !currentSessionId || currentSessionId === takenSessionId) return;
    const draft = takeRefusedDraft(takenSessionId, next.id, false);
    if (!draft) return;
    setQuestion((current) => [current, draft.question].filter(Boolean).join("\n\n"));
    setAttachments((current) => current.length > 0 ? current : draft.attachments);
    setNotSent(true);
    if (takenConversation) setHeldElsewhere(takenConversation);
  }, [unsent, currentSessionId, takenSessionId, takenConversation, setQuestion, setAttachments]);
  const heldNotice = useMemo((): ToastItem | null => heldElsewhere && {
    id: `held-${heldElsewhere.sessionId}`, severity: "info", expiresAt: Infinity, sticky: true, kind: "conversation-elsewhere",
    message: [
      heldElsewhere.computer === null ? t("chatGroup.openAtOpenedComputer") : t("chatGroup.openElsewhere", { computer: heldElsewhere.computer }),
      ...(notSent ? [t("chatGroup.messageNotSent")] : []),
    ].join(" "),
    action: {
      label: t("chatGroup.bringHere"),
      run: () => { void sessionLoad(heldElsewhere.sessionId, applyLoadedSession, true).then((moved) => { if (!moved) setHeldElsewhere(heldElsewhere); }); },
    },
  }, [heldElsewhere, notSent, sessionLoad, applyLoadedSession, t]);

  const handleLoadSessionAndRefresh = useCallback(async (sessionId: string) => {
    const loaded = await handleLoadSession(sessionId);
    if (loaded !== false) await env.refreshSessions();
    return loaded;
  }, [handleLoadSession, env]);

  const handleFork = useCallback(async (entryIdx: number) => {
    const target = entries[entryIdx];
    if (target?.kind !== "user" && target?.kind !== "assistant") return;
    if (target.messageId === undefined) return;
    await sessionFork(target.messageId, entryIdx, truncateToEntry);
  }, [entries, sessionFork, truncateToEntry]);

  // Ask the host before rewind: only it can return original input and refuse unrecoverable images or server-resource
  // provenance.
  const handleReturnHere = useCallback(async (entryIdx: number, mode: RewindMode = "conversation"): Promise<{ ok: boolean }> => {
    const entry = entries[entryIdx];
    if (entry?.kind !== "user") return { ok: false };
    if (entry.messageId === undefined) {
      appendSystemEntry(t("chatView.returnHereFailed", {
        error: formatIpcError("message-not-found", undefined),
      }));
      return { ok: false };
    }
    const res = await api.chatRewindTo(entry.messageId, mode);
    if (!res.ok) {
      // The wire code is a kebab-case token; formatIpcError owns turning it into a sentence, the same as every other refusal
      // surfaced here.
      appendSystemEntry(
        t("chatView.returnHereFailed", { error: res.error === "code-restore-conflict"
          ? t("codeRewind.conflict", { files: (res.conflictingFiles ?? []).join("\n") })
          : formatIpcError(res.error, undefined) }),
      );
      return { ok: false };
    }
    // A code rewind restored files from a checkpoint; a conversation-only rewind touched none.
    if (mode !== "conversation") notifyWorkspaceFilesChanged("checkpoint");
    if (mode === "code") return { ok: true };
    // The bubble goes too: its text is in the composer now, and leaving it in the transcript would read as a message that is
    // still part of the thread.
    truncateToEntry(entryIdx - 1);
    setQuestion(res.text);
    // The turn ran under this persona, so the composer returns to it — coming back to the moment before a send means coming
    // back to how it was addressed.
    if (res.personaPromptId !== undefined) env.setActivePresetId(res.personaPromptId);
    // The sidebar row previews the last thing said in the conversation, and that is no longer what it was a moment ago.
    await env.refreshSessions();
    return { ok: true };
  }, [api, entries, truncateToEntry, appendSystemEntry, env, t]);

  const handleToggleStar = useCallback(
    (entryIdx: number) =>
      env.starredToggle(entryIdx, entries, currentSessionId),
    [env, entries, currentSessionId],
  );

  // A finished tool call or turn may have changed project files: open file lists and viewers ask main again.
  useEffect(() => api.onChatStream(notifyWorkspaceFilesChangedByStream), [api]);

  // Main stores a conversation, titled by its first request, as soon as it accepts the turn, but the window's list is read,
  // not pushed. While this tile's conversation is not listed yet, frames of its turn re-read the list (one read at a time, a
  // few reads per conversation), so the header and the sidebar name it while the turn runs instead of saying 새 대화 until it
  // ends. A read that lands before acceptance is followed by the next frame's; a conversation the list never shows (a kind it
  // leaves out) stops asking after the cap, and asking stops as soon as it is listed.
  const listingRef = useRef({ sessionId: currentSessionId, listed: false, refresh: env.refreshSessions, ownStream: ownStreamId, reading: false, reads: 0 });
  if (listingRef.current.sessionId !== currentSessionId) listingRef.current.reads = 0;
  listingRef.current.sessionId = currentSessionId;
  const listedSession = currentSessionId ? env.sessionsById.get(currentSessionId) : undefined;
  listingRef.current.listed = listedSession !== undefined;
  listingRef.current.refresh = env.refreshSessions;
  listingRef.current.ownStream = ownStreamId;
  useEffect(() => api.onChatStream((ev) => {
    const listing = listingRef.current;
    if (listing.listed || listing.reading || listing.reads >= MID_TURN_LIST_READS || !listing.sessionId || ev.type === "done") return;
    // A frame names its conversation, or (most frames) carries only its stream: then it is this chat's only when it is the
    // stream of this chat's running turn, so another pane's turn spends none of this chat's reads.
    if (ev.sessionId !== undefined ? ev.sessionId !== listing.sessionId : ev.streamId === undefined || ev.streamId !== listing.ownStream()) return;
    listing.reading = true;
    listing.reads += 1;
    void Promise.resolve(listing.refresh())
      .catch((error: unknown) => console.warn("[ave] conversation list refresh failed:", error))
      .finally(() => { listing.reading = false; });
  }), [api]);

  // Accessibility signals: one cue per agent turn of this group. A stop the user pressed is theirs, so the frames that close
  // that turn stay silent; the tracker is told before the abort is sent, ahead of those frames.
  useEffect(() => api.onChatStream((ev) => {
    const cue = turnSignalTracker.observe(ev);
    if (cue) getAccessibilitySignalEngine().signal(cue.id, cue.eventKey);
  }), [api, turnSignalTracker]);

  const [stoppedStream, setStoppedStream] = useState<number | null>(null);
  const answerStopping = streaming && stoppedStream !== null && stoppedStream === ownStreamId();
  const stopAttempt = useRef(0);
  const handleAbort = useCallback(async () => {
    const attempt = ++stopAttempt.current;
    const stream = ownStreamId();
    flushStreamingText();
    turnSignalTracker.noteUserStop();
    setStoppedStream(stream);
    // The owned completion frame marks the interrupted draft.
    try {
      if ((await api.chatAbort()).ok) return;
    } catch {
      // A failed abort leaves the original answer running.
    }
    if (stopAttempt.current !== attempt || ownStreamId() !== stream) return;
    turnSignalTracker.clearUserStop();
    setStoppedStream(null);
  }, [api, flushStreamingText, ownStreamId, turnSignalTracker]);

  const handleGuide = useCallback(async (
    text: string,
    intent?: UserKeyboardIntentSnapshot,
    appSource?: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    if (text.trim().length === 0) return { ok: false, error: "empty-text" };
    try {
      const result = await api.chatGuide(text, intent, appSource);
      // Main-process handler returns `{ ok: boolean, error?: string }`. Type-narrow defensively since the IPC boundary is
      // `Promise<unknown>`.
      if (result && typeof result === "object" && "ok" in result) {
        const r = result as { ok: boolean; error?: string };
        if (r.ok) {
          return { ok: true };
        }
        return { ok: false, error: r.error ?? "unknown-error" };
      }
      return { ok: false, error: "invalid-response" };
    } catch (err) {
      return { ok: false, error: (err as Error)?.message ?? "ipc-error" };
    }
  }, [api]);

  const handleImportAndLoad = useCallback(async () => {
    const sessionId = await env.onImport();
    if (!sessionId) return;
    await handleLoadSessionAndRefresh(sessionId);
  }, [env, handleLoadSessionAndRefresh]);

  const newChatPendingRef = useRef(false);
  const retryVerificationRef = useRef<(() => Promise<boolean>) | null>(null);
  const [acceptsPendingDraft, setAcceptsPendingDraft] = useState(false);
  useEffect(() => {
    if (!sessionChangePending) {
      retryVerificationRef.current = null;
      setAcceptsPendingDraft(false);
    }
  }, [sessionChangePending]);
  const hasActiveComposition = useCallback(() => composerRef.current?.isComposing?.() ?? false, []);
  const hasUnsentInput = useCallback(() => pendingAttachments.current > 0 || attachmentsRef.current.length > 0
    || unsentQueueInputReader.current?.() === true || hasActiveComposition() || !isComposerDraftEmpty(composerDraftRef.current),
  [attachmentsRef, composerDraftRef, hasActiveComposition]);
  const startNewChat = useCallback(
    async (project?: { projectRoot?: string; projectName?: string }, opening?: NewChatOpening, options?: NewChatOptions) => {
      if (newChatPendingRef.current || isStreaming() || (!options?.repair
        && (!getAppliedSessionId() || isSessionChangePending() || hasUnsentInput()))) {
        options?.onUnavailable?.();
        return false;
      }
      resetInputRef.current = "sealed";
      newChatPendingRef.current = true;
      const carryDraft = (options?.acceptsDraft === true
        || (options?.repair === true && (entries.length === 0 || isComposerDraftEmpty(composerDraftRef.current))))
        && !(opening && "insertion" in opening);
      const isCurrent = () => mountedRef.current && (options?.isCurrent?.() ?? true);
      const settleStagedAppDraft = (previous: string, next?: string) => {
        const staged = stagedAppDraftRef.current;
        stagedAppDraftRef.current = null;
        if (!staged) return;
        if (next && next !== previous) {
          parkComposerDraft(previous, staged.text, staged.source);
        } else if (staged.source) stageAppMessage(staged.text, staged.source);
        else setQuestion(staged.text);
      };
      const refused = options?.onRefused ?? reportChatNewRefused;
      const previous = getAppliedSessionId();
      let verifiedSession: string | undefined;
      let failedReadToken: number;
      const verify = () => reconcileHeldSession((loaded) => {
        clearForNewChat();
        if (loaded.length > 0) applyLoadedSession(loaded);
      }, (sessionId) => {
        verifiedSession = sessionId;
        options?.onBindingRead?.(sessionId);
        if (carryDraft) draftCarryFromRef.current = previous;
        // The conversation on screen is replaced from here on, so its opening goes with it also when the person's focus has moved on.
        if (!mountedRef.current) return;
        if (opening && "insertion" in opening) {
          setNewChatInsertion({ sessionId, insertion: opening.insertion });
        } else if (opening) {
          newChatDraftRef.current = { sessionId, text: opening.draft, appSource: opening.appSource };
          setMemoryFix(opening.fixMemory ? { sessionId, memory: opening.fixMemory } : null);
        }
      }, previous);

      const verifyWithRetry = async () => (await verify()) !== null || (await verify()) !== null;
      const finish = (started: boolean) => {
        if (started) {
          retryVerificationRef.current = null;
          resetInputRef.current = null;
          settleStagedAppDraft(previous, verifiedSession);
          setAcceptsPendingDraft(false);
          if (isCurrent() && verifiedSession) options?.onVerified?.(verifiedSession);
          void env.refreshSessions();
        }
        return started;
      };
      const retryVerification = async () => {
        if (!isCurrent() || newChatPendingRef.current || !isSessionChangePending()
          || retryVerificationRef.current !== retryVerification || getSessionReadToken() !== failedReadToken) return false;
        newChatPendingRef.current = true;
        try {
          const verified = await runSessionChange(verifyWithRetry);
          if (!verified) {
            failedReadToken = getSessionReadToken();
            refused("new-chat-verification-failed", retryVerification);
          }
          return finish(verified);
        } finally {
          newChatPendingRef.current = false;
        }
      };
      try {
        const started = await runSessionChange(async () => {
          if (!isCurrent()) return false;
          let created: Awaited<ReturnType<typeof api.chatNew>>;
          try {
            created = options?.preserveResumeTarget ? await api.chatNew(project, { preserveResumeTarget: true })
              : options?.keepsPickedModel ? await api.chatNew(project, { keepsPickedModel: true }) : await api.chatNew(project);
          } catch {
            invalidateSession();
            const restored = await reconcileHeldSession(applyLoadedSession, options?.onBindingRead);
            settleStagedAppDraft(previous, restored ?? undefined);
            if (restored !== null) {
              refused("session-mismatch");
              return false;
            }
            // A lost reply can leave the destination on its old or its new session.
            const retryBinding = async () => {
              if (!isCurrent() || retryVerificationRef.current !== retryBinding || getSessionReadToken() !== failedReadToken) return false;
              const verified = await runSessionChange(async () => (await reconcileHeldSession(applyLoadedSession, options?.onBindingRead)) !== null);
              if (verified) retryVerificationRef.current = null;
              else {
                failedReadToken = getSessionReadToken();
                refused("new-chat-verification-failed", retryBinding);
              }
              return false;
            };
            failedReadToken = getSessionReadToken();
            retryVerificationRef.current = retryBinding;
            refused("new-chat-verification-failed", retryBinding);
            return false;
          }
          if (!created.ok) {
            if (isChatNewResetUnavailable(created.error) && options?.onUnavailable) options.onUnavailable();
            else refused(created.error);
            return false;
          }
          invalidateSession();
          if (carryDraft && isCurrent()) {
            resetInputRef.current = "draft";
            setAcceptsPendingDraft(true);
          }
          if (await verifyWithRetry()) return true;
          failedReadToken = getSessionReadToken();
          retryVerificationRef.current = retryVerification;
          refused("new-chat-verification-failed", retryVerification);
          return false;
        });
        return finish(started);
      } finally {
        newChatPendingRef.current = false;
        resetInputRef.current = retryVerificationRef.current && carryDraft ? "draft" : null;
        if (!retryVerificationRef.current) {
          settleStagedAppDraft(previous, verifiedSession);
          setAcceptsPendingDraft(false);
        }
      }
    },
    [api, isStreaming, entries.length, composerDraftRef, isSessionChangePending, runSessionChange, invalidateSession, reconcileHeldSession, getAppliedSessionId, getSessionReadToken,
      applyLoadedSession, clearForNewChat, env, reportChatNewRefused, hasUnsentInput, setQuestion, stageAppMessage, draftCarryFromRef, newChatDraftRef],
  );

  const handleAttachmentWarning = useCallback((message: string) => {
    pushTileNotice({ severity: "warning", message, ttlMs: 8000 });
  }, [pushTileNotice]);

  // Arguments are collected by host chrome. The renderer
  // has no `window.prompt`, and a composer draft would re-enter as
  // `user-keyboard`. An argument-less prompt skips the form entirely.
  const [mcpPromptAwaitingArgs, setMcpPromptAwaitingArgs] = useState<McpPromptEntry | null>(null);
  const [pluginPromptAwaitingArgs, setPluginPromptAwaitingArgs] = useState<AgentPluginTemplatePrompt | null>(null);

  const runPluginPrompt = useCallback(async (prompt: AgentPluginTemplatePrompt, args: string) => {
    try {
      const envelope = formatAgentPluginTemplatePrompt(prompt, args);
      await handleAskRef.current?.(envelope, "plugin-prompt", undefined, { pluginPromptId: prompt.id });
    } catch {
      pushTileNotice({ severity: "error", message: t(prompt.id.startsWith("extension:")
        ? "agentPluginPrompt.extensionFailed" : "agentPluginPrompt.failed"), ttlMs: 10000 });
    }
  }, [handleAskRef, pushTileNotice, t]);

  const handleRunPluginPrompt = useCallback((prompt: AgentPluginTemplatePrompt) => {
    if (prompt.body.includes("{args}")) {
      setPluginPromptAwaitingArgs(prompt);
      return;
    }
    void runPluginPrompt(prompt, "");
  }, [runPluginPrompt]);

  const runMcpPrompt = useCallback(
    async (prompt: McpPromptEntry, args: Record<string, string>) => {
      // The prompt NAME is server-authored, so it is bounded before it goes near host chrome (React escapes it; this is about
      // layout, and about the toast staying readable).
      const label = prompt.name.slice(0, 64);
      const fail = (error?: string) => {
        // The handler distinguishes rate-limited from empty-prompt from
        // prompt-failed. Collapsing them into one string is what makes "it just
        // doesn't work" undiagnosable — `formatIpcError` already owns the wording
        // for each code, and falls back to the generic line for an unknown one.
        pushTileNotice({
          severity: "error",
          message: formatIpcError(error, undefined, {
            fallbackContext: t("app.mcpPromptFailed", { name: label }),
          }),
          ttlMs: 10000,
        });
      };
      // One catch for the whole path: an IPC rejection, a missing bridge, or a send-gate refusal all surface as a toast rather
      // than an unhandled rejection the user never sees.
      try {
        const outcome = await window.ave?.mcp?.getPrompt?.(prompt.serverId, prompt.name, args);
        if (!outcome || outcome.ok !== true) {
          fail(outcome?.ok === false ? outcome.error : undefined);
          return;
        }
        // The host clipped what the server returned. Saying so is the difference between a prompt that looks complete and one the
        // user knows is partial.
        if (outcome.truncated || (outcome.omittedBlocks ?? 0) > 0) {
          pushTileNotice({
            severity: "warning",
            message: t("app.mcpPromptClipped", { name: label }),
            ttlMs: 8000,
          });
        }
        await handleAskRef.current?.(outcome.envelope, "mcp-prompt");
      } catch {
        fail();
      }
    },
    [handleAskRef, pushTileNotice, t],
  );

  const handleRunMcpPrompt = useCallback((prompt: McpPromptEntry) => {
    if (prompt.arguments.length > 0) {
      setMcpPromptAwaitingArgs(prompt);
      return;
    }
    void runMcpPrompt(prompt, {});
  }, [runMcpPrompt]);

  const handleMcpPromptArgsSubmit = useCallback(
    (prompt: McpPromptEntry, args: Record<string, string>) => {
      setMcpPromptAwaitingArgs(null);
      void runMcpPrompt(prompt, args);
    },
    [runMcpPrompt],
  );

  // The approval card is drawn in the PANE holding the conversation that
  // asked. This tile claims the sessions it owns (its own, and its
  // sub-agents'), so no other surface draws their cards; the cards render
  // over this conversation's composer while the conversation is drawn, and
  // in the pane frame's settle slot while a view covers it.
  useEffect(
    () => {
      // Hidden tree panes claim no cards; requests remain queued with sidebar attention. Routed panes still draw their cards in
      // settle slots.
      if (paneHidden) return;
      return approvals.claims.claim(chatGroupId, ownsSession);
    },
    // `ownsSession` is stable and reads refs, so what this tile owns changes
    // without the claim changing. Re-claiming on every such change is how
    // the window learns to re-read the predicate; without it a request parked
    // before this tile knew its session (a reload) stays unclaimed beside the
    // card this tile draws for the same request.
    [approvals.claims, chatGroupId, ownsSession, currentSessionId, ownedChildSessionIds, paneHidden],
  );
  // A request names the session that asked. A sub-agent's ask names the
  // child's session, which the tile that spawned it also owns — its turn is
  // the one waiting on the answer. Read from state, not from the refs the
  // predicate above uses: those are written at commit, one render later.
  const ownedApprovals = useMemo(
    () => approvals.queue.filter((req) =>
      req.sessionId !== undefined && parksConversationTurn(req)
        && sessionOwnedBy(currentSessionId, ownedChildSessionIds, req.sessionId)),
    [approvals.queue, currentSessionId, ownedChildSessionIds],
  );
  // Do not mount approval docks in hidden tree panes: their autofocus would steal focus back to the hidden conversation.
  const drawnApprovals = useMemo(
    () => (paneHidden ? [] : ownedApprovals),
    [paneHidden, ownedApprovals],
  );
  // A question is a gate with a deadline, so the same rule as the approvals
  // above: a hidden pane keeps holding it — nothing else received it — and
  // stops drawing it. Kept here rather than moved to the window because ONE
  // surface has to own the answer: resolving is `dismissAskQuestion`, and a
  // second copy of the queue would leave the tile showing a card whose gate
  // is already closed.
  const drawnAskQuestions = useMemo(
    () => (paneHidden ? [] : askQuestions),
    [paneHidden, askQuestions],
  );
  // Which of the pane's two slots draws them: over the composer while the conversation is what the pane shows, the frame's
  // settle slot while a view covers it. Never both — one card, one place.
  const routed = hidden && !paneHidden;
  const pendingApprovals = useMemo(() => routed ? [] : drawnApprovals, [routed, drawnApprovals]);
  setTileNoticesCovered(pendingApprovals.length > 0);
  const composerAskQuestions = routed ? [] : drawnAskQuestions;
  const settleApprovalHead = routed ? drawnApprovals[0] ?? null : null;
  // Both cards sit at the same z-index, so DOM order is the stacking order: the question first, the approval after it — the
  // approval stays the topmost decision, as it is over the composer in ChatView.
  const settle: ReactNode = routed ? (
    <>
      <QuestionOverlay api={api} requests={drawnAskQuestions} onResolved={dismissAskQuestion} />
      <CoveredConversationApprovalDock
        queue={drawnApprovals}
        conversation={{
          sessionId: currentSessionId,
          title: listedSession?.title ?? storedSessionTitle,
          messages: entries.flatMap((entry) => entry.kind === "user" || entry.kind === "assistant"
            ? [{ role: entry.kind, content: entry.text }]
            : []),
        }}
        onOpenConversation={() => env.onReturnToConversation(chatGroupId)}
        proposedChoice={
          settleApprovalHead !== null && approvals.proposal?.requestId === settleApprovalHead.id
            ? approvals.proposal.choice
            : null
        }
        onDecide={(choice, pattern, extras) => {
          if (settleApprovalHead === null) return;
          void approvals.decide(settleApprovalHead.id, choice, pattern, extras);
        }}
        onOpenPermanentDeny={approvals.openPermanentDeny}
        interactionLocked={
          settleApprovalHead !== null && approvals.lockedRequestId === settleApprovalHead.id
        }
        reviewerSuggestion={approvals.reviewerSuggestion}
      />
    </>
  ) : null;

  // A turn that ends while an ask of ITS OWN session is still parked here ended
  // without an answer: the host settled the ask (timeout, cancel) and moved on,
  // and the transcript shows a failed call with nothing that says why. Name what
  // was blocked next to it, and let go of the dead card — its buttons no longer
  // reach anything. A child's ask is not this turn's to close: a sub-agent can
  // outlive its parent's turn, and `agent-action` asks are not turn-bound.
  const turnEndApprovalsRef = useRef({
    ownedApprovals, currentSessionId, appendSystemEntry, dropSettled: approvals.dropSettled, t,
  });
  useLayoutEffect(() => {
    turnEndApprovalsRef.current = {
      ownedApprovals, currentSessionId, appendSystemEntry, dropSettled: approvals.dropSettled, t,
    };
  });
  useEffect(() => api.onChatStream((ev) => {
    if (ev.type !== "done") return;
    const turnEnd = turnEndApprovalsRef.current;
    const unanswered = turnEnd.ownedApprovals.filter(
      (req) => req.category === "tool" && req.sessionId === turnEnd.currentSessionId,
    );
    // From another computer the turn can end before this window hears that its answer arrived.
    const dropped = turnEnd.dropSettled(unanswered.map((req) => req.id));
    if (dropped.length === 0) return;
    const tools = [...new Set(unanswered.filter(({ id }) => dropped.includes(id)).map((req) => req.toolName))].join(", ");
    turnEnd.appendSystemEntry(turnEnd.t("chatView.approvalUnansweredNotice", { tools }));
  }), [api]);

  // The project home's continue-chat start offers text here; a draft the user left is never replaced (offerComposerText).
  const [composerFocusRequest, setComposerFocusRequest] = useState<object | null>(null);
  const offerComposerText = useCallback((text: string) => {
    if (isSubmitLocked()) return false;
    const offered = offerComposerTextTo(composerDraftRef.current, text);
    if (offered.filled) setComposerDraft(offered.draft);
    setComposerFocusRequest({});
    return offered.filled;
  }, [composerDraftRef, isSubmitLocked, setComposerDraft]);

  useRegisterChatGroupSession(registry, chatGroupId, {
    entries, streaming, hidden, paneHidden,
    askQuestions, resolveAskQuestion: dismissAskQuestion,
    childSessionIds: ownedChildSessionIds,
    sideChat,
    applyLoadedSession, applyInitialSession, clearForNewChat,
    resetForNewSession, restoreSubAgentSpawns,
    ask: handleAsk,
    currentSessionId,
    currentSessionProject,
    loadSession: async (sessionId: string) => (await handleLoadSessionAndRefresh(sessionId)) !== false,
    sendSuggestion: async (text) => await sendSuggestionRef.current?.(text) ?? false,
    offerComposerText,
    focusComposer: () => setComposerFocusRequest({}),
    stageAppMessage: (text, source) => {
      if (resetInputRef.current) stagedAppDraftRef.current = { text, source };
      else stageAppMessage(text, source);
    },
    appendSystemEntry,
    startNewChat,
    hasUnsentInput, hasActiveComposition, composerTextarea: () => composerRef.current?.textarea() ?? null,
  });

  const actions = useMemo(
    () => buildChatGroupActions({
      t,
      pinned: Boolean(currentSessionId && env.isSessionStarred(currentSessionId)),
      onTogglePin: () =>
        currentSessionId
          ? env.handleToggleSessionStar(
              currentSessionId,
              listedSession?.title,
            )
          : Promise.resolve(),
      onExport: env.onExport,
      onImport: handleImportAndLoad,
    }),
    [t, currentSessionId, listedSession?.title, env, handleImportAndLoad],
  );

  // Each column belongs to this conversation and opens from its own frame.
  const panelVisible = panelOpen && !columnsVisibility.panelHiddenForWidth;
  const panelLabel = columnsVisibility.panelHiddenForWidth ? t("chatPreviewRail.hiddenForWidth")
    : panelVisible ? t("chatPreviewRail.close") : t("chatPreviewRail.open");
  // The side chat holds a card the user cannot see from here — the panel is closed, or another tab is up. The window decided
  // that; the toggle only carries the dot, because opening the panel is how the user reaches it.
  const sideChatPendingAnswer =
    sideChat !== null && env.pendingAnswers.sideChatSessionIds.has(sideChat.sessionId);
  const thumbnailVisible = thumbnailOpen && !columnsVisibility.thumbnailHiddenForWidth;
  const thumbnailLabel = t(columnsVisibility.thumbnailHiddenForWidth ? "chatThumbnails.hiddenForWidth"
    : thumbnailVisible ? "chatThumbnails.close" : "chatThumbnails.open");
  const trailing = (
    <>
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon" className={`${HEADER_BUTTON_CLASS} aria-disabled:cursor-not-allowed`}
          onClick={() => {
            if (!columnsVisibility.thumbnailHiddenForWidth) onThumbnailOpenChange(!thumbnailOpen);
          }} title={thumbnailLabel}
          aria-disabled={columnsVisibility.thumbnailHiddenForWidth}
          aria-label={thumbnailLabel} aria-pressed={thumbnailVisible} data-testid={TEST_IDS.paneThumbnailToggle}>
          <GalleryVerticalEnd className="h-4 w-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{thumbnailLabel}</TooltipContent>
    </Tooltip>
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className={`relative ${HEADER_BUTTON_CLASS} aria-disabled:cursor-not-allowed`}
          onClick={() => {
            if (!columnsVisibility.panelHiddenForWidth) onSidePanelOpenChange(!panelOpen);
          }}
          title={panelLabel}
          aria-label={panelLabel}
          aria-pressed={panelVisible}
          aria-disabled={columnsVisibility.panelHiddenForWidth}
          data-testid={TEST_IDS.panePanelToggle}
        >
          {panelVisible ? <PanelRightClose className="h-4 w-4" /> : <PanelRightOpen className="h-4 w-4" />}
          {sideChatPendingAnswer ? <PendingAnswerDot testId="pane-panel-toggle-pending-answer" /> : null}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{panelLabel}</TooltipContent>
    </Tooltip>
    </>
  );

  const dismissMemoryFix = useCallback(() => setMemoryFix(null), []);
  const restoreAppDraft = useCallback((text: string, appSource: string) => {
    setComposerDraft(current => current.text ? current : { ...current, text, appSource });
  }, [setComposerDraft]);
  // The matches are entry numbers of the focused conversation; in any other they would name unrelated messages.
  const search = useMemo(() => focused || env.search.searchMatches.length === 0 ? env.search
    : { ...env.search, searchMatches: [], searchMatchSet: new Set<number>() }, [focused, env.search]);
  const chatContextValue = useMemo<ChatContextValue>(() => ({
    earlierMessages: sessionChangePending ? undefined : earlierMessages,
    laterMessages: sessionChangePending ? undefined : laterMessages,
    historyProtection,
    openingSession,
    resumeProgress: streaming && !sessionChangePending ? resumeProgress : undefined,
    entries, streaming, editBusy,
    question, appSource: composerDraft.appSource, draftIdentity: composerDraft, setQuestion, chatEndRef, currentSessionId, hidden,
    publishSideChatSurface: setSideChatSurface,
    hasApiKey: chatEnv.effectiveLlmReady, settingsLoaded: env.settingsLoaded,
    activeChatModel: chatEnv.activeChatModel,
    onChooseModel,
    onOpenSettings: env.onOpenSettings,
    onOpenMemory: env.onOpenMemory,
    onOpenRoutine: env.onOpenRoutine,
    memoryFix: memoryFix?.sessionId === currentSessionId ? memoryFix.memory : null,
    onDismissMemoryFix: dismissMemoryFix,
    composerFocusRequest,
    ...search,
    contextOverflowPct, usedTokens, contextBudget, effectiveBudget,
    llmContextWindow: chatEnv.llmContextWindow, llmInputLimit: chatEnv.llmInputLimit,
    autoCompactEnabled: env.autoCompactEnabled,
    tpmLimit, tpmPct, isTpmOverflow,
    usageAvailable: chatEnv.apiUsageProjectionAvailable,
    rolePresets: env.rolePresets, activePreset: env.activePreset,
    activePresetId: env.activePresetId, setActivePresetId: env.setActivePresetId,
    subscriptionRuntimePolicy: chatEnv.subscriptionRuntimePolicy,
    subscriptionImageAttachmentProvider: chatEnv.subscriptionImageAttachmentProvider,
    subscriptionFileAttachmentProvider: chatEnv.subscriptionFileAttachmentProvider,
    subscriptionUnavailableProvider: chatEnv.subscriptionUnavailableProvider,
    subscriptionPendingProvider: chatEnv.subscriptionPendingProvider,
    attachments, setAttachments, attachmentNCounter,
    enableThinkingChat: env.enableThinkingChat,
    processingDisplayLevel: env.processingDisplayLevel,
    busyEnterMode: env.busyEnterMode,
    reasoningAvailable: chatEnv.chatReasoningAvailable,
    toggleThinking: env.toggleThinking, costEstimate, costBadgeClass,
    activeVendor: chatEnv.apiUsageProjectionAvailable ? chatEnv.llmVendor : undefined,
    llmVendor: chatEnv.llmVendor, llmModel: chatEnv.llmModel, llmRouteModalities: chatEnv.llmRouteModalities,
    llmImageTokenRoute: chatEnv.llmImageTokenRoute,
  }), [
    earlierMessages, laterMessages, sessionChangePending, openingSession, resumeProgress,
    entries, streaming, editBusy,
    question, composerDraft, currentSessionId, hidden, env, chatEnv, onChooseModel, search, memoryFix, dismissMemoryFix, composerFocusRequest,
    contextOverflowPct, usedTokens, contextBudget, effectiveBudget,
    tpmLimit, tpmPct, isTpmOverflow,
    attachments, setAttachments, costEstimate, costBadgeClass,
  ]);

  const pendingAppDraft = composerDraft.pendingAppDrafts?.[0];
  const storageScope = JSON.stringify([currentSessionKind, currentSessionProject.projectRoot]);
  const transcriptView = useTranscriptView({ tile: chatGroupId, scope: storageScope, lineage: currentSessionId });
  useLayoutEffect(() => {
    if (!streaming) transcriptView.settle();
  }, [transcriptView, streaming]);
  useLayoutEffect(() => () => retireEdit(), [retireEdit, transcriptView]);
  const handleSave = useCallback((index: number, text: string) =>
    handleEditSave(index, text, transcriptView), [handleEditSave, transcriptView]);

  const content = (
    <ConversationModelContext.Provider value={conversationModel}>
    <ChatContextProvider value={chatContextValue}>
      {/* Getting Started's first reply counts an answer this transcript draws only while the view draws this tile (not
          Settings or another view routed over it, nor a tile the tree hides). */}
      <GuideReplyShownContext.Provider value={!hidden}>
      <AnswerStoppingContext.Provider value={answerStopping}>
      <ChatView
        transcriptView={transcriptView}
        api={api}
        onOpenRoutine={env.onOpenRoutine}
        sessionChangePending={sessionChangePending || newChatDeparturePending}
        departurePending={newChatDeparturePending}
        isDepartureLocked={isDepartureLocked}
        isInputLocked={isInputLocked}
        isSubmitLocked={isSubmitLocked}
        acceptsPendingDraft={acceptsPendingDraft}
        unsentQueueInputReader={unsentQueueInputReader}
        sendSuggestionRef={sendSuggestionRef}
        newChatNotice={newChatNotice ?? (bindingNotice ? { visibleToast: bindingNotice, onToastDismiss: () => setBindingNotice(null) }
          : savedDetailsCopy?.sessionId === currentSessionId ? { visibleToast: savedDetailsCopy.toast, onToastDismiss: () => setSavedDetailsCopy(null) }
          : heldNotice ? { visibleToast: heldNotice, onToastDismiss: () => setHeldElsewhere(null) } : undefined)}
        composerRef={composerRef}
        trackStaging={trackStaging}
        chatGroupId={chatGroupId}
        revealMessage={revealMessage}
        onMessageRevealHandled={onMessageRevealHandled}
        restoreAppDraft={restoreAppDraft}
        onAsk={(q, intent, opts) => {
          // The fix card has done its job once the request is sent; keeping it would refocus the composer on every return.
          if (!opts?.preserveComposer && memoryFix?.sessionId === currentSessionId) setMemoryFix(null);
          const appSource = opts?.appSource;
          if (appSource) {
            const envelope = formatAppMessageEnvelope(q, appSource);
            return handleAsk(envelope, "app-message", intent, {
              ...opts,
              onRefused: () => {
                opts?.onRefused?.();
                restoreAppDraft(q, appSource);
              },
            });
          }
          return handleAsk(q, "default", intent, opts);
        }}
        onRunMcpPrompt={handleRunMcpPrompt}
        onRunPluginPrompt={handleRunPluginPrompt}
        onEditSave={handleSave}
        onFork={handleFork}
        onReturnHere={handleReturnHere}
        onToggleStar={handleToggleStar}
        onRetryEffort={handleRetryEffort}
        onContinueFromLastUser={handleContinueFromLastUser}
        starredMessages={env.starredMessages.get(currentSessionId)}
        onAbort={handleAbort}
        onQueueInterrupt={handleQueueInterrupt}
        onGuide={handleGuide}
        subAgentSpawns={subAgentSpawns}
        loadedSkills={loadedSkills}
        hasAskQuestions={composerAskQuestions.length > 0}
        askQuestions={composerAskQuestions}
        onResolveAskQuestion={dismissAskQuestion}
        approvalSentenceInterceptSubmit={env.approvalSentenceInterceptSubmit}
        pendingApprovals={pendingApprovals}
        waitsAtComputer={waitsAtComputer}
        busyEnterMode={env.busyEnterMode}
        sideChatPendingAnswer={sideChatPendingAnswer}
        sideChatWorking={sideChat?.streaming ?? false}
        plugins={env.plugins}
        onSelectPlugin={env.onSelectPlugin}
        onOpenApprovalQueue={env.onOpenApprovalQueue}
        currentSessionKind={currentSessionKind}
        currentSessionTitle={listedSession?.title ?? currentSessionTitle}
        onLoadSession={handleLoadSessionAndRefresh}
        commandActions={env.commandActions}
        slashPickerOpen={env.slashPickerOpen}
        onSlashPickerOpenChange={env.onSlashPickerOpenChange}
        statusBar={tileStatusBar}
        onAttachmentWarning={handleAttachmentWarning}
        thumbnailOpen={thumbnailOpen}
        onColumnsVisibilityChange={setColumnsVisibility}
        sidePanelOpen={panelOpen}
        onSidePanelOpenChange={onSidePanelOpenChange}
        sideChatOpenRequest={env.sideChatOpenRequest?.chatGroupId === chatGroupId
          ? env.sideChatOpenRequest
          : undefined}
        onSessionsChanged={env.refreshSessions}
        activeProject={conversationProject}
        workspaceProjects={env.workspaceProjects}
        projectName={env.projectName}
        onNewChatForProject={env.onNewChatForProject}
        onProjectError={env.onProjectError}
        appDraftSuggestion={pendingAppDraft ? {
          appName: env.plugins.find((plugin) => plugin.pluginId === pendingAppDraft.appSource.slice(4))?.label
            ?? pendingAppDraft.appSource.slice(4),
          text: pendingAppDraft.text,
          onReplace: acceptPendingAppDraft,
          onDismiss: dismissPendingAppDraft,
        } : undefined}
      />
      </AnswerStoppingContext.Provider>
      </GuideReplyShownContext.Provider>
      {/* The arguments form belongs to the tile that asked for the prompt:
          a window-level dialog would send the result to whichever tile
          happened to be focused when the user finished typing. */}
      <HoldWhileClosing>{mcpPromptAwaitingArgs && (
        <McpPromptArgsDialog
          prompt={mcpPromptAwaitingArgs}
          onCancel={() => setMcpPromptAwaitingArgs(null)}
          onSubmit={handleMcpPromptArgsSubmit}
        />
      )}</HoldWhileClosing>
      <HoldWhileClosing>{pluginPromptAwaitingArgs && (
        <AgentPluginPromptArgsDialog
          prompt={pluginPromptAwaitingArgs}
          onCancel={() => setPluginPromptAwaitingArgs(null)}
          onSubmit={(prompt, args) => {
            setPluginPromptAwaitingArgs(null);
            void runPluginPrompt(prompt, args);
          }}
        />
      )}</HoldWhileClosing>
    </ChatContextProvider>
    </ConversationModelContext.Provider>
  );

  // A turn's end re-reads it (the agent may have added or changed an item), and so does coming back from the schedule panel.
  const titleAccessory = (
    <ScheduleChatChip api={api} sessionId={currentSessionId} refreshKey={`${streaming}:${hidden}`} onOpenRoutine={env.onOpenRoutine} />
  );

  return <>{children({ actions, trailing, titleAccessory, content, settle, currentSessionId })}</>;
}
