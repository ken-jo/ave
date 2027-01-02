import { useTranscriptDerivationEntries } from "./hooks/use-transcript-derivation-entries.js";
import { useIdleTranscript } from "./hooks/use-idle-transcript.js";
import { useFocusOnce } from "./hooks/use-focus-once.js";
import { indexTurnSummaries } from "./utils/index-turn-summaries.js";
import { useScheduleRunRecords } from "./hooks/use-schedule-run-records.js";
import { chatSurface } from "./components/chat-surface.js";
import { isIdStandInTitle, resolveConversationTitle } from "../../shared/conversation-title.js";
import type { RewindMode } from "../../shared/code-rewind.js";
import type { SessionKind } from "../../shared/session-lookup.js";
import { RewindDialog } from "./dialogs/RewindDialog.js";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "../../i18n/react.js";
import { ChevronDown } from "lucide-react";
import { Button } from "../../components/ui/button.js";
import type { ChatEntry } from "../../lib/chat-stream-state.js";
import { isDebugStreamEnabled } from "../../lib/debug-stream.js";
import { ViewModeBanner, type ViewModeState } from "./components/ViewModeBanner.js";
import { TokenProgressRing } from "./components/TokenProgressRing.js";
import { type StatusBarProps } from "./components/StatusBar.js";
import { ChatSidePanel } from "./components/ChatSidePanel.js";
import type { SideChatOpenRequest } from "./components/SideChatView.js";

import { getApi } from "./api-client.js";
import { useChatContext } from "./context/ChatContext.js";
import { useInputStatusRow } from "./hooks/use-input-status-row.js";
import { ConversationModelContext } from "./hooks/use-conversation-model.js";
import { ModelPickLines } from "./components/ModelPickLine.js";
import { captureComposerKeyboardIntent, composerDropZoneProps, type ComposerHandle } from "./components/Composer.js";
import { useSuggestedReplies } from "./hooks/use-suggested-replies.js";
import { chatSetup } from "./utils/chat-setup.js";
import { hasActiveSuggestedReplies } from "./utils/composer-placeholder.js";
import type { PluginEntry } from "./types.js";
import type { QuickAction } from "./components/command-actions.js";
import { type AskUserQuestionRequest } from "./components/AskUserQuestionCard.js";
import type { ApprovalRequest, AveApi } from "./types.js";
import { ApprovalDock, type ApprovalDockProps } from "./components/permissions/ApprovalDock.js";
import { useApprovalSurface } from "./hooks/use-approval.js";
import type { SubAgentSpawn } from "./subagents/types.js";
import type { SkillBadgeProps } from "./components/SkillBadge.js";
import type { UserKeyboardIntentSnapshot } from "../../shared/chat-origin.js";
import type { McpPromptEntry } from "./components/slash-picker-data.js";
import type { AgentPluginTemplatePrompt } from "../../shared/agent-plugin-prompt.js";
import type { ProjectIdentity } from "../../shared/project-identity.js";
import { approvalTriggerMessage, latestUserTurnKey } from "./utils/classify-turn-entries.js";
import { collectChatPreviewModel, type ChatPreviewTarget } from "./preview/preview-targets.js";
import { useWorkspaceChanges } from "./hooks/use-workspace-changes.js";
import type { FileWorkspaceReveal } from "./preview/workspace-changes.js";
import { useAgentDocumentPanel } from "./preview/use-agent-document-panel.js";
import { PageOpenerContext } from "./preview/open-page.js";
import { browserTabOwners, tabVisibleTo, useWorkspaceTabs } from "./preview/workspace-tabs.js";
import { isMovableTabKind, registerSideTabsSink, useSurfaceMoves, type MovableTabKind } from "./preview/surface-moves.js";
import { emitMainLayoutChange, terminalCwd } from "./preview/main-layout-restore.js";
import { useConversationPanel } from "./preview/use-conversation-panel.js";
import { forgetActiveSurface } from "./preview/active-surface.js";
import { savedSurfaceOf } from "./preview/main-layout-snapshot.js";
import { webSurfaceLocation } from "./preview/web-surfaces.js";
import { registerChatTranscriptUnderlay } from "./preview/chat-transcript-underlays.js";
import { attachToComposer, registerComposerTarget } from "./preview/composer-targets.js";
import { closeBrowserTab, registerBrowserTabHost, useBrowserControlState } from "./preview/agent-browser-bridge.js";
import { SIDE_PANEL_WIDTH_PREF, usePanelWidth } from "./hooks/use-panel-width.js";
import { normalizeBrowserNavigationUrl } from "./preview/url-safety.js";
import { createPortal } from "react-dom";
import { usePanePanelSlot } from "./components/PaneFrame.js";
import { computeToolActivity, resolveTranscriptUrls } from "./utils/tool-activity.js";
import { collectPromptHistory } from "./utils/prompt-history.js";
import { interruptedTurnOffer } from "./utils/history.js";
import { InterruptedTurnBanner } from "./components/InterruptedTurnBanner.js";
import { SuggestedTasksPanel } from "./components/SuggestedTasksPanel.js";
import type { SuggestedTask } from "./suggested-tasks/provider.js";
import { sidePanelLayout, useContainerNarrow } from "./hooks/use-container-narrow.js";
import { CHAT_THUMBNAIL_WIDTH, chatColumnsLayout, type ChatColumnsVisibility } from "./preview/chat-columns-layout.js";
import { ChatThumbnailColumn } from "./components/chat-thumbnail-column.js";
import { SIDE_PANEL_MIN_RESERVE } from "../../shared/side-panel.js";
import type { TranscriptView } from "./state/transcript-view.js";
import { holdsSelection } from "./state/transcript-selection.js";
import { useTranscriptInteractions } from "./hooks/use-transcript-interactions.js";
import { useChatScroll, type ChatMessageRevealRequest } from "./hooks/use-chat-scroll.js";
import { useCheckpointView } from "./hooks/use-checkpoint-view.js";
import type { ComposerSendOptions } from "./hooks/use-send-message.js";
import { useConversationInput } from "./hooks/use-conversation-input.js";
import { isApprovalSentenceInput } from "./hooks/use-approval-sentence.js";
import { useAttachmentPicker } from "./hooks/use-attachment-picker.js";
import { ContentSearchContext } from "./components/ProgressiveContent.js";
import { TranscriptRenderer } from "./components/TranscriptRenderer.js";
import { ChatTranscript } from "./components/ChatTranscript.js";
import { ResumeProgressNotice } from "./components/ResumeProgressNotice.js";
import { AnswerStoppingContext } from "./components/AssistantCard.js";
import { ChatComposerDock } from "./components/ChatComposerDock.js";
import { GivenJobCard, WorkerChoice } from "./components/GivenWork.js";
import { useGivenWork } from "./hooks/use-given-work.js";
import { ComposerContextNotice } from "./components/ComposerContextNotice.js";
import type { ProjectErrorReporter } from "./hooks/use-add-project-folder.js";
import { TEST_IDS } from "../../shared/test-ids.js";
import type { AttachmentRejection } from "../../shared/attachment-rejection.js";
import { attachmentRejectionMessage } from "./format-ipc-error.js";
import { DockedPanelColumn, useDockedPanelMotion } from "./components/DockedWorkPanel.js";
import { formatTokensExact } from "../../lib/cost-format.js";
import { MemorySaveNoticeRows, useComposerTextFlag, useMemorySaveNotices, type MemoryNotice } from "./components/MemorySaveNotices.js";
import { MemoryFixCard } from "./components/MemoryFixCard.js";
import { AppDraftBanner, type AppDraftBannerProps } from "./components/AppDraftBanner.js";
import { matchesShortcut } from "./hooks/use-shortcuts.js";

const noEntries: ChatEntry[] = [];

/** Chat state comes from context; user-action callbacks remain explicit props. */
export interface ChatViewProps {
  transcriptView: TranscriptView;
  api: AveApi;
  onOpenRoutine?: (routineId: string) => void;
  sessionChangePending: boolean;
  acceptsPendingDraft?: boolean;
  unsentQueueInputReader?: React.RefObject<(() => boolean) | null>;
  /** Filled with the send a suggestion card uses, beside the composer. */
  sendSuggestionRef?: React.RefObject<((text: string) => Promise<boolean>) | null>;
  newChatNotice?: React.ComponentProps<typeof ChatComposerDock>["newChatNotice"];
  composerRef: React.RefObject<ComposerHandle | null>;
  trackStaging?: import("./hooks/use-attachment-picker.js").TrackAttachmentStaging;
  departurePending?: boolean;
  isDepartureLocked?: () => boolean;
  isInputLocked?: () => boolean;
  isSubmitLocked?: () => boolean;
  appDraftSuggestion?: AppDraftBannerProps;
  onAsk: (
    q: string,
    intent?: UserKeyboardIntentSnapshot,
    opts?: ComposerSendOptions,
  ) => void | Promise<void>;
  /** Run a server-declared MCP prompt (staged, untrusted provenance). */
  onRunMcpPrompt: (prompt: McpPromptEntry) => void;
  onRunPluginPrompt: (prompt: AgentPluginTemplatePrompt) => void;
  onEditSave: (idx: number, text: string) => void | Promise<void>;
  onFork: (idx: number) => void | Promise<void>;
  /** Restore returns text to the composer unsent; code-only keeps history. Refusals preserve the current conversation. */
  onReturnHere: (idx: number, mode?: RewindMode) => Promise<{ ok: boolean }>;
  onToggleStar: (idx: number) => void | Promise<void>;
  onRetryEffort: () => void | Promise<void>;
  /** userBubble is present only when Continue appends a new user row instead of rerunning the existing one. */
  onContinueFromLastUser?: (sessionId: string, opts?: { userBubble?: string; authority?: import("../../shared/chat-origin.js").ContinueAuthority }) => Promise<boolean>;
  starredMessages?: ReadonlyMap<number, string>;
  onAbort: () => void | Promise<void>;
  onQueueInterrupt?: (state: "requested" | "refused") => void;
  /** Mid-stream "guide" utterance — non-interrupting direction adjustment. Returns IPC result so caller can preserve typed text on rejection. */
  onGuide: (text: string, intent?: UserKeyboardIntentSnapshot, appSource?: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  restoreAppDraft: (text: string, appSource: string) => void;
  /** Workflow state stays at App level to survive view navigation. */
  subAgentSpawns: SubAgentSpawn[];
  loadedSkills: SkillBadgeProps[];
  /** Pending questions suppress routine overlays. */
  hasAskQuestions: boolean;
  /** Pending ask_user_question requests rendered in the non-modal composer dock. */
  askQuestions: AskUserQuestionRequest[];
  /** App-owned `/allow` interceptor; approval UI itself lives beside routed content. */
  approvalSentenceInterceptSubmit?: (text: string) => boolean;
  /** Only this conversation draws its own pending questions and those of its sub-agents. */
  pendingApprovals: readonly ApprovalRequest[];
  waitsAtComputer?: boolean;
  /** A turn-parking approval this conversation owns is live, whether or not this view draws its card (a routed or hidden pane
   * draws none). Holds the message queue; omitted, the drawn cards decide. */
  busyEnterMode?: "steer" | "queue";
  /** Called when a card submits or is dismissed; removes it from `askQuestions`. */
  onResolveAskQuestion: (id: string) => void;
  /** Plugin list — surfaced inside the SlashPicker's plugin category. */
  plugins: PluginEntry[];
  onSelectPlugin: (viewKey: string) => void;
  /** Opens the deferred approval queue dialog from the footer approval count. */
  onOpenApprovalQueue?: () => void;
  currentSessionKind?: SessionKind;
  currentSessionTitle?: string;
  onLoadSession?: (sessionId: string) => void | boolean | Promise<void | boolean>;

  commandActions: QuickAction[];
  slashPickerOpen: boolean;
  onSlashPickerOpenChange: (open: boolean) => void;
  // sessionId remains stable until the user explicitly branches from a checkpoint.

  /** Toast surface rendered directly above the composer input. */
  statusBar?: StatusBarProps;
  /** App-owned toast producer for attachment capability warnings. */
  onAttachmentWarning?: (message: string) => void;
  /** Requested session-preview column state, preserved when the tile is narrow. */
  thumbnailOpen?: boolean;
  /** Controlled right-side work panel state, toggled from the title bar. */
  sidePanelOpen?: boolean;
  onColumnsVisibilityChange?: (visibility: ChatColumnsVisibility) => void;
  onSidePanelOpenChange: (open: boolean) => void;
  /** Tile identity addresses side-panel tabs during surface moves. */
  chatGroupId?: string;
  revealMessage?: ChatMessageRevealRequest | null;
  onMessageRevealHandled?: (nonce: number) => void;
  /** Side-chat requests target the tile whose conversation owns the panel. */
  sideChatOpenRequest?: SideChatOpenRequest | undefined;
  /** Tell the window its conversation list is stale — a side-chat turn moves a row in it. */
  onSessionsChanged?: (() => void | Promise<void>) | undefined;
  /** Use the window's hidden-card verdict so panel tabs and pane toggles show the same attention dot. */
  sideChatPendingAnswer?: boolean;
  /** A turn is running in the side chat — its tab shows the loader. */
  sideChatWorking?: boolean;
  /** Active project — drives the empty-state composer's project selector trigger label. */
  activeProject?: ProjectIdentity;
  /** Use the sidebar's project list so both selectors agree. */
  workspaceProjects?: ProjectIdentity[];
  /** The name every project surface shows; the composer's project chip uses it. */
  projectName?: (project: ProjectIdentity) => string;
  onNewChatForProject?: (project: { projectRoot?: string; projectName?: string }) => void | Promise<void>;
  onProjectError?: ProjectErrorReporter;
}


export function ChatView({ transcriptView, api, onOpenRoutine, sessionChangePending, acceptsPendingDraft, unsentQueueInputReader, sendSuggestionRef, newChatNotice, composerRef, trackStaging, departurePending, isDepartureLocked, isInputLocked, isSubmitLocked, appDraftSuggestion, onAsk, onRunMcpPrompt, onRunPluginPrompt, onEditSave, onFork, onReturnHere, onToggleStar, onRetryEffort, onContinueFromLastUser, starredMessages, onAbort, onQueueInterrupt, onGuide, restoreAppDraft, subAgentSpawns, loadedSkills, waitsAtComputer, hasAskQuestions, askQuestions, onResolveAskQuestion, approvalSentenceInterceptSubmit, pendingApprovals, busyEnterMode, plugins, onSelectPlugin, onOpenApprovalQueue, currentSessionKind = "main", currentSessionTitle, onLoadSession, commandActions, slashPickerOpen, onSlashPickerOpenChange, statusBar, onAttachmentWarning, thumbnailOpen = false, sidePanelOpen = false, onColumnsVisibilityChange, onSidePanelOpenChange, sideChatOpenRequest, onSessionsChanged, sideChatPendingAnswer = false, sideChatWorking = false, activeProject, workspaceProjects, projectName, onNewChatForProject, onProjectError, chatGroupId, revealMessage, onMessageRevealHandled }: ChatViewProps) {
  const { t } = useTranslation();
  const approvals = useApprovalSurface();
  const approvalHead = pendingApprovals[0] ?? null;
  const approvalId = approvalHead?.id;
  const decideApproval = approvals.decide;
  const handleApprovalDecision = useCallback<ApprovalDockProps["onDecide"]>((choice, pattern, extras) => {
    if (approvalId === undefined) return;
    void decideApproval(approvalId, choice, pattern, extras);
  }, [approvalId, decideApproval]);
  const workflowApi = getApi();
  const debugStreamEnabled = isDebugStreamEnabled();
  // The conversation column is the drop target, not only the input: a file let go over the transcript is attached too.
  const composerDropZone = useMemo(() => composerDropZoneProps(composerRef), [composerRef]);
  const suggestedReplies = useSuggestedReplies(api);
  const suggestedRepliesActive = hasActiveSuggestedReplies(suggestedReplies);
  const readingColumnClass = "chat-reading-column mx-auto w-full max-w-(--reading-column-max)";
  const {
    entries, streaming, editBusy, earlierMessages, laterMessages, historyProtection, openingSession, resumeProgress,
    question, appSource, draftIdentity, setQuestion, chatEndRef, currentSessionId, hidden,
    hasApiKey, activeChatModel, onChooseModel, settingsLoaded, onOpenSettings, onOpenMemory, memoryFix, onDismissMemoryFix, composerFocusRequest = null,
    searchOpen, searchMatches, searchMatchSet, searchIdx, searchHighlight, searchCase,
    contextOverflowPct, usedTokens, contextBudget, effectiveBudget, autoCompactEnabled,
    tpmLimit, tpmPct,
    rolePresets, activePresetId, setActivePresetId,
    attachments, setAttachments, attachmentNCounter,
    enableThinkingChat, processingDisplayLevel, reasoningAvailable, toggleThinking, usageAvailable, subscriptionRuntimePolicy, subscriptionImageAttachmentProvider, subscriptionFileAttachmentProvider, subscriptionUnavailableProvider, subscriptionPendingProvider,
    costEstimate, costBadgeClass, activeVendor,
    llmVendor, llmModel, llmRouteModalities,
  } = useChatContext();
  const conversationModel = useContext(ConversationModelContext);

  const browserControl = useBrowserControlState();
  const visibleBrowserOwners = useMemo(() => browserTabOwners(currentSessionId, browserControl.tabs.map((tab) => tab.owner)), [currentSessionId, browserControl.tabs]);

  // Checkpoint view mode owns both transcript slicing and auto-scroll suppression.
  const [viewMode, setViewMode] = useState<ViewModeState | null>(null);
  useEffect(() => {
    if (revealMessage?.sessionId === currentSessionId) setViewMode(null);
  }, [currentSessionId, revealMessage]);

  const visibleEntries = useMemo(
    () => viewMode ? entries.slice(0, viewMode.slicedRangeEnd) : entries,
    [entries, viewMode],
  );
  const previewEntries = useTranscriptDerivationEntries(visibleEntries, ["user", "tool_group", "imported_trigger", "turn_summary"]);
  const activityEntries = useTranscriptDerivationEntries(entries, ["user", "tool_group"]);
  // Offer new-chat controls only after readiness settles, with no pending request or suggestion ghost.
  const emptyConversation =
    !sessionChangePending &&
    hasAskQuestions === false &&
    visibleEntries.length === 0 &&
    hasApiKey !== null &&
    !suggestedRepliesActive &&
    viewMode === null;
  // Composer width follows layout, not emptiness, to avoid a jump on first send.
  const dockColumnClass = "chat-composer-column mx-auto w-full max-w-(--reading-column-max) min-w-0";
  // Close the project selector when its empty-state trigger unmounts.
  const [projectSelectorOpen, setProjectSelectorOpen] = useState(false);
  useEffect(() => {
    if (!emptyConversation) setProjectSelectorOpen(false);
  }, [emptyConversation]);
  // Sub-agent rows come only from live spawn events with addressable child session ids.
  const [openedDocuments, setOpenedDocuments] = useState<{ sessionId: string; targets: ChatPreviewTarget[] } | null>(null);
  // Activity includes the whole loaded conversation. A checkpoint preview may only use its visible prefix.
  const previewUrls = useMemo(() => resolveTranscriptUrls(previewEntries), [previewEntries]);
  const previewModel = useMemo(() => {
    const model = collectChatPreviewModel({ entries: previewEntries, attachments, urls: previewUrls });
    model.targets = model.targets.map((target) => target.kind === "file" && target.sourceTurnId !== undefined
      ? { ...target, workspaceRoot: activeProject?.projectRoot }
      : target);
    if (openedDocuments?.sessionId === currentSessionId) {
      const openedTargetIds = new Set(openedDocuments.targets.map((target) => target.id));
      model.targets = model.targets.filter((target) => !openedTargetIds.has(target.id));
      model.targets.push(...openedDocuments.targets);
    }
    return model;
  }, [attachments, previewEntries, previewUrls, openedDocuments, currentSessionId, activeProject?.projectRoot]);
  const reviewTurnKey = useMemo(() => latestUserTurnKey(previewEntries), [previewEntries]);
  const workspaceChanges = useWorkspaceChanges({ api, sessionId: currentSessionId, streaming,
    turnKey: reviewTurnKey, files: previewModel.files, targets: previewModel.targets, workspaceRoot: activeProject?.projectRoot });
  const [fileReveal, setFileReveal] = useState<{ sessionId: string; request: FileWorkspaceReveal } | null>(null);
  const previewTargetIds = useMemo(
    () => new Set(previewModel.targets.map((target) => target.id)),
    [previewModel.targets],
  );
  // Read target ids through a ref so session-switch pruning sees the entries committed with the new session id.
  const previewTargetIdsRef = useRef(previewTargetIds);
  useEffect(() => {
    previewTargetIdsRef.current = previewTargetIds;
  }, [previewTargetIds]);
  const [selectedPreviewId, setSelectedPreviewId] = useState<string | null>(null);
  // Keep workspace tabs in ChatView so closing the rail or navigating away does not destroy them.
  const workspaceTabs = useWorkspaceTabs();
  const handleRevealChangedFile = useCallback((path: string) => {
    workspaceTabs.ensureContainerTab("file-browser");
    setFileReveal((previous) => ({ sessionId: currentSessionId, request: { path, token: (previous?.request.token ?? 0) + 1 } }));
    onSidePanelOpenChange(true);
  }, [workspaceTabs, currentSessionId, onSidePanelOpenChange]);
  const surfaceMoves = useSurfaceMoves();
  const { adoptTab, releaseTab, hasTab, setActiveTabId: selectWorkspaceTab } = workspaceTabs;
  const openSidePanelRef = useRef(onSidePanelOpenChange);
  openSidePanelRef.current = onSidePanelOpenChange;
  // Persist terminal directories and page addresses with the pane layout.
  const savedTabsRef = useRef({ tabs: workspaceTabs.tabs, browserUrlByTab: workspaceTabs.browserUrlByTab, activeTabId: workspaceTabs.activeTabId, currentSessionId, visibleBrowserOwners });
  savedTabsRef.current = { tabs: workspaceTabs.tabs, browserUrlByTab: workspaceTabs.browserUrlByTab, activeTabId: workspaceTabs.activeTabId, currentSessionId, visibleBrowserOwners };
  const sidePanelVisibleRef = useRef(false);
  const panelOwnerRef = useRef<() => string | null>(() => null);
  // A tab that moved away and left the panel empty takes the panel with it: an open panel with no tabs is the workspace
  // launcher, which nobody asked for here and which floats over the conversation once the move narrows it.
  const releasedTabRef = useRef(false);
  useEffect(() => {
    if (!releasedTabRef.current) return;
    releasedTabRef.current = false;
    if (workspaceTabs.tabs.length === 0) openSidePanelRef.current(false);
  }, [workspaceTabs.tabs]);
  // This pane's terminals and pages as a saved layout records them: the panel of the conversation it shows.
  const panelTabsRef = useRef(() => savedTabsRef.current.tabs.filter((tab) => isMovableTabKind(tab.kind)).map((tab) => savedSurfaceOf(
    { tabId: tab.id, kind: tab.kind as MovableTabKind, ordinal: tab.ordinal },
    tab.kind === "terminal" ? terminalCwd(tab.id) : null,
    tab.kind === "browser" ? webSurfaceLocation(tab.id) ?? savedTabsRef.current.browserUrlByTab[tab.id] ?? null : null,
  )));
  useEffect(() => {
    if (chatGroupId === undefined) return undefined;
    const unregister = registerSideTabsSink(chatGroupId, {
      owner: () => panelOwnerRef.current(),
      adopt: adoptTab,
      // Whether the move emptied the panel is decided once the tab list commits (below), not from this render's list:
      // a tab adopted in the same batch keeps the panel open.
      release: (tabId) => {
        const tab = releaseTab(tabId);
        if (tab) releasedTabRef.current = true;
        return tab;
      },
      open: () => openSidePanelRef.current(true),
      activate: (tabId) => {
        if (!hasTab(tabId)) return false;
        selectWorkspaceTab(tabId);
        openSidePanelRef.current(true);
        return true;
      },
      snapshot: () => panelTabsRef.current(),
      visibleTabId: () => {
        if (!sidePanelVisibleRef.current) return null;
        // The panel shows only this chat's tabs (ChatSidePanel's own rule), so another chat's active agent page is not visible here.
        const { activeTabId, currentSessionId: shownSession, visibleBrowserOwners: shownOwners } = savedTabsRef.current;
        const tabs = savedTabsRef.current.tabs.filter((tab) => tabVisibleTo(tab, shownSession, shownOwners));
        return (tabs.find((tab) => tab.id === activeTabId) ?? tabs[0])?.id ?? null;
      },
    });
    return () => {
      unregister();
      // Clear the side-chat target when its group leaves.
      for (const tab of savedTabsRef.current.tabs) if (isMovableTabKind(tab.kind)) forgetActiveSurface(tab.id);
    };
  }, [chatGroupId, adoptTab, releaseTab, hasTab, selectWorkspaceTab]);
  const savedTabsKey = workspaceTabs.tabs.filter((tab) => isMovableTabKind(tab.kind)).map((tab) => `${tab.id}=${workspaceTabs.browserUrlByTab[tab.id] ?? ""}`).join("|");
  const seenSubAgentSpawnKeysRef = useRef<Set<string>>(new Set());
  // Keep persisted panel width beside the tab store so it survives panel unmount.
  const {
    width: sidePanelWidth,
    setWidth: setSidePanelWidth,
    commitWidth: commitSidePanelWidth,
  } = usePanelWidth(api, SIDE_PANEL_WIDTH_PREF);
  // Measure both optional columns so hiding one cannot change the visibility decision.
  const chatViewRootRef = useRef<HTMLDivElement | null>(null);
  const [chatViewRootElement, setChatViewRootElement] = useState<HTMLDivElement | null>(null);
  const handleChatViewRootRef = useCallback((element: HTMLDivElement | null) => {
    chatViewRootRef.current = element;
    setChatViewRootElement(element);
  }, []);
  const dockedPanelMotionRef = useRef<HTMLDivElement | null>(null);
  const panelSlot = usePanePanelSlot();
  const inFrame = panelSlot !== null;
  const panelHost = panelSlot?.panel ?? null;
  const transcriptStageRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const host = inFrame ? panelHost : chatViewRootElement;
    const stage = transcriptStageRef.current;
    return host && stage ? registerChatTranscriptUnderlay(host, stage) : undefined;
  }, [inFrame, panelHost, chatViewRootElement]);
  const tileElement = panelSlot?.tile ?? null;
  const { width: containerWidth, isNarrow } = useContainerNarrow(inFrame ? tileElement : chatViewRootElement);
  const columns = chatColumnsLayout(containerWidth, thumbnailOpen, sidePanelOpen, sidePanelWidth, isNarrow);
  // An explicitly revealed file remains reachable when the chat cannot spare a docked column.
  const revealedPanelOverlay = sidePanelOpen && columns.panelHiddenForWidth && fileReveal?.sessionId === currentSessionId;
  useEffect(() => {
    onColumnsVisibilityChange?.({ thumbnailHiddenForWidth: columns.thumbnailHiddenForWidth, panelHiddenForWidth: columns.panelHiddenForWidth && !revealedPanelOverlay });
  }, [onColumnsVisibilityChange, columns.thumbnailHiddenForWidth, columns.panelHiddenForWidth, revealedPanelOverlay]);
  const panelLayout = revealedPanelOverlay ? sidePanelLayout(containerWidth, true) : columns.panelLayout;
  const [panelOverlayBottom, setPanelOverlayBottom] = useState(0);
  useLayoutEffect(() => {
    const root = chatViewRootRef.current;
    if (!root || panelLayout.mode !== "overlay") { setPanelOverlayBottom(0); return undefined; }
    const anchors = [...root.querySelectorAll<HTMLElement>('[data-composer-placement], [data-approval-request-id]')]
      .filter((element) => !element.hasAttribute("data-approval-request-id") || element.dataset.approvalRequestId === approvalHead?.id);
    const measure = () => {
      const bounds = root.getBoundingClientRect();
      const tops = anchors.map((element) => element.getBoundingClientRect()).filter((rect) => rect.height > 0).map((rect) => rect.top);
      setPanelOverlayBottom(tops.length ? Math.max(0, bounds.bottom - Math.min(...tops)) : 0);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    for (const anchor of anchors) observer.observe(anchor);
    return () => observer.disconnect();
  }, [panelLayout.mode, approvalHead]);
  const sessionApproval = approvalHead?.sessionId === currentSessionId ? approvalHead : null;
  const approvalEntries = useTranscriptDerivationEntries(sessionApproval ? entries : noEntries, ["user", "imported_trigger"]);
  const approvalTrigger = useMemo(() => sessionApproval
    ? approvalTriggerMessage(approvalEntries, sessionApproval.createdAt) : undefined,
    [sessionApproval, approvalEntries]);
  const approvalConversationTitle = useMemo(() => {
    if (approvalHead === null) return "";
    return resolveConversationTitle({
      sessionId: currentSessionId ?? "",
      title: currentSessionTitle,
      messages: currentSessionTitle ? undefined : entries.flatMap((entry) => entry.kind === "assistant"
        || entry.kind === "user" && entry.injectHint !== "sub-agent" && !entry.resumesInterruptedTurn
        ? [{ role: entry.kind, content: entry.text }] : []),
    }, t);
  }, [approvalHead, currentSessionId, currentSessionTitle, entries, t]);
  // On the card the message that caused the request says more than the title of the conversation it stands in; the details name the conversation.
  // A conversation without a title is called what its tile calls it, on every card: a label that spells its id is no name.
  const approvalConversationUntitled = isIdStandInTitle(currentSessionId ?? "", approvalConversationTitle);
  const approvalConversationLabel = approvalTrigger ?? (approvalConversationUntitled ? t("mainToolbar.newChat") : approvalConversationTitle);

  const dockedPanelWidth = revealedPanelOverlay
    ? Math.min(panelLayout.max, Math.max(panelLayout.min, sidePanelWidth)) : columns.panelWidth;
  const dockedPanelShouldOpen = columns.panelVisible || revealedPanelOverlay;
  sidePanelVisibleRef.current = dockedPanelShouldOpen && !hidden;
  useEffect(() => {
    emitMainLayoutChange();
  }, [savedTabsKey, workspaceTabs.activeTabId, dockedPanelShouldOpen, hidden]);
  const dockedPanelMotion = useDockedPanelMotion(dockedPanelShouldOpen);
  const { present: dockedPanelPresent, expanded: dockedPanelExpanded } = dockedPanelMotion;
  // Keep side-chat and agent-browser tabs mounted while hidden to preserve pending gates and working pages.
  const sideChatKeepsPanel = workspaceTabs.tabs.some((tab) =>
    (tab.kind === "side-chat" && !tab.content) || tab.agentRequestId !== undefined);
  const pageOpener = useAgentDocumentPanel({
    api: window.ave?.preview, sessionId: currentSessionId ?? undefined, workspaceTabs,
    panelVisible: dockedPanelShouldOpen && dockedPanelPresent && dockedPanelExpanded, panelHidden: columns.panelHiddenForWidth && !revealedPanelOverlay,
    element: () => chatViewRootRef.current, targets: previewModel.targets,
    addTarget: (sessionId, target) => setOpenedDocuments((previous) => ({ sessionId, targets: [
      ...(previous?.sessionId === sessionId ? previous.targets.filter((existing) => existing.id !== target.id) : []), target,
    ] })),
    openPanel: () => onSidePanelOpenChange(true),
  });

  const handleSidePanelWidthChange = useCallback(
    (px: number) => {
      setSidePanelWidth(px);
    },
    [setSidePanelWidth],
  );
  const handleSidePanelWidthCommit = useCallback(
    (px: number) => {
      setSidePanelWidth(px);
      commitSidePanelWidth(Math.max(SIDE_PANEL_MIN_RESERVE, px));
    },
    [commitSidePanelWidth, setSidePanelWidth],
  );

  // Tool-derived local paths have no authorized OS-open channel; offer system-open only for web items.
  const activityUrls = activityEntries === previewEntries ? previewUrls : undefined;
  const sidePanelMounted = dockedPanelPresent || sideChatKeepsPanel;
  const toolActivity = useMemo(() => sidePanelMounted ? computeToolActivity(activityEntries, activityUrls) : undefined,
    [sidePanelMounted, activityEntries, activityUrls]);
  const promptHistory = useMemo(() => collectPromptHistory(activityEntries), [activityEntries]);

  // Memory notices sit under the message they came from; one whose row is not on screen follows the last row.
  const { notices: memoryNoticeList, undo: undoMemoryNotice, dismiss: dismissMemoryNotice, toggleDetail: toggleMemoryNoticeDetail } =
    useMemorySaveNotices(api, currentSessionId);
  const memoryNoticeController = useMemo(
    () => ({ undo: undoMemoryNotice, dismiss: dismissMemoryNotice, toggleDetail: toggleMemoryNoticeDetail }),
    [undoMemoryNotice, dismissMemoryNotice, toggleMemoryNoticeDetail],
  );
  // Only whether the composer is empty matters here. The rows read it from this flag, so neither typing nor emptying the
  // composer redraws the transcript.
  const composerTextFlag = useComposerTextFlag(question.trim() !== "");
  const userTextByMessageId = useMemo(() => {
    if (memoryNoticeList.length === 0) return;
    const anchors = new Set(memoryNoticeList.map(notice => notice.anchorMessageId));
    const byId = new Map<string, string>();
    for (const entry of previewEntries) {
      if (entry.kind === "user" && entry.messageId && anchors.has(entry.messageId)) {
        byId.set(entry.messageId, /^\/remember\s/.test(entry.text) ? entry.text : "");
      }
    }
    return byId;
  }, [previewEntries, memoryNoticeList]);
  const renderMemoryNotices = useCallback((notices: MemoryNotice[], anchorMessageId?: string) => {
    const commandText = anchorMessageId !== undefined ? userTextByMessageId?.get(anchorMessageId) : undefined;
    // 다시 시도 puts the /remember command back in the composer: sending stays the user's own keystroke.
    const retry = commandText
      ? {
          composerHasText: composerTextFlag,
          onRetry: () => {
            if (isInputLocked?.()) return;
            setQuestion(commandText);
            requestAnimationFrame(() => composerRef.current?.focus());
          },
        }
      : undefined;
    return (
      <MemorySaveNoticeRows
        notices={notices}
        controller={memoryNoticeController}
        onOpenMemory={onOpenMemory}
        {...(retry ? { retry } : {})}
      />
    );
  }, [userTextByMessageId, composerTextFlag, isInputLocked, setQuestion, memoryNoticeController, onOpenMemory, composerRef]);
  const renderAfterUserMessage = useCallback((messageId: string) => {
    const anchored = memoryNoticeList.filter((notice) => notice.anchorMessageId === messageId);
    const { first, raised } = conversationModel?.view.pick ?? {};
    const picked = first?.messageId === messageId || raised?.messageId === messageId;
    if (anchored.length === 0 && !picked) return null;
    return (
      <>
        {picked ? <ModelPickLines model={conversationModel} messageId={messageId} onOpenProviders={() => onOpenSettings("llm")} /> : null}
        {anchored.length > 0 ? renderMemoryNotices(anchored, messageId) : null}
      </>
    );
  }, [conversationModel, memoryNoticeList, onOpenSettings, renderMemoryNotices]);
  const trailingMemoryNotices = memoryNoticeList.filter(
    (notice) => notice.anchorMessageId === undefined || !userTextByMessageId?.has(notice.anchorMessageId),
  );
  // Offer interrupted-session continuation; never run it automatically.
  const interruptedOffer = useMemo(
    () => (streaming || viewMode || !currentSessionId || !onContinueFromLastUser
      ? null
      : interruptedTurnOffer(entries)),
    [entries, streaming, viewMode, currentSessionId, onContinueFromLastUser],
  );
  // Suggested tasks fill the composer for user review and placeholder replacement before sending.
  const handleChooseSuggestedTask = useCallback((task: SuggestedTask) => {
    if (isInputLocked?.()) return;
    setQuestion(task.prompt);
    requestAnimationFrame(() => composerRef.current?.focus());
  }, [isInputLocked, setQuestion, composerRef]);
  // Text offered from outside the composer (the project home's continue-chat start) puts the caret here, whether it landed or
  // the user's own draft was kept; once, as above.
  useFocusOnce(composerFocusRequest, () => composerRef.current?.focus());

  // Single-click reuses an ephemeral preview; double-click pins a durable tab.
  const routeActivity = useCallback((target: string, web: boolean, mode: "ephemeral" | "pinned") => {
    const open = mode === "pinned" ? workspaceTabs.openPinned : workspaceTabs.openInEphemeral;
    if (web) {
      const safe = normalizeBrowserNavigationUrl(target);
      if (!safe) return;
      open({ source: "browser", url: safe });
    } else {
      const fileTarget = previewModel.targets.find(
        (candidate) => "path" in candidate && candidate.path === target,
      );
      if (fileTarget) {
        open({ source: "preview", targetId: fileTarget.id });
      } else {
        // Open the file browser when a path has no preview target.
        workspaceTabs.addTab("file-browser");
      }
    }
    onSidePanelOpenChange(true);
  }, [workspaceTabs, previewModel.targets, onSidePanelOpenChange]);
  const routeActivityItem = useCallback(
    (target: string, web: boolean) => routeActivity(target, web, "ephemeral"),
    [routeActivity],
  );
  const handlePreviewTarget = useCallback((target: ChatPreviewTarget) => {
    const openedTarget = target.kind === "file" ? { ...target, workspaceRoot: activeProject?.projectRoot } : target;
    setOpenedDocuments((previous) => ({ sessionId: currentSessionId, targets: [
      ...(previous?.sessionId === currentSessionId ? previous.targets.filter((existing) => existing.id !== target.id) : []),
      openedTarget,
    ] }));
    workspaceTabs.openInEphemeral({ source: "preview", targetId: target.id });
    setSelectedPreviewId(target.id);
    onSidePanelOpenChange(true);
  }, [workspaceTabs, onSidePanelOpenChange, currentSessionId, activeProject?.projectRoot]);
  const routeActivityItemPinned = useCallback(
    (target: string, web: boolean) => routeActivity(target, web, "pinned"),
    [routeActivity],
  );

  const openActivityItemInSystemApp = useCallback((target: string, web: boolean) => {
    if (web) {
      const safe = normalizeBrowserNavigationUrl(target);
      if (safe) void api.openExternalUrl(safe);
    }
    // Tool-derived local paths have no authorized OS-open channel.
  }, [api]);

  useEffect(() => {
    setSelectedPreviewId(null);
  }, [currentSessionId]);

  // Prune session-scoped tabs only on session switch; URL and launcher tabs outlive sessions, and streaming reclassification
  // must not close tabs.
  const { pruneContentTabs, closeContainerTab } = workspaceTabs;
  useEffect(() => {
    pruneContentTabs((targetId) => previewTargetIdsRef.current.has(targetId));
  }, [currentSessionId, pruneContentTabs]);

  // Sub-agent lists belong to a conversation and close on session switch; terminal/browser containers outlive it.
  useEffect(() => {
    closeContainerTab("subagent");
  }, [currentSessionId, closeContainerTab]);

  // A chat with nothing of its own in the panel, only another chat's agent pages, starts with the panel closed.
  const panelOnSwitchRef = useRef({ tabs: workspaceTabs.tabs, onSidePanelOpenChange });
  panelOnSwitchRef.current = { tabs: workspaceTabs.tabs, onSidePanelOpenChange };
  useEffect(() => {
    const { tabs, onSidePanelOpenChange: setOpen } = panelOnSwitchRef.current;
    if (tabs.some((tab) => !tabVisibleTo(tab, currentSessionId, visibleBrowserOwners))
      && !tabs.some((tab) => tab.kind !== "subagent" && tabVisibleTo(tab, currentSessionId, visibleBrowserOwners))) setOpen(false);
  }, [currentSessionId, visibleBrowserOwners]);

  // The work panel belongs to the conversation (owner decision 2026-12-11): it leaves and returns with it. Declared after the
  // effect above so a panel the conversation brings back stays open.
  const panelOwner = useConversationPanel({
    sessionId: currentSessionId,
    chatGroupId,
    store: workspaceTabs,
    contents: () => {
      const { tabs, activeTabId } = savedTabsRef.current;
      const panelTabs = panelTabsRef.current();
      const records = tabs.filter((tab) => isMovableTabKind(tab.kind));
      return { tabs: panelTabs, records, activeTabId: panelTabs.some((tab) => tab.tabId === activeTabId) ? activeTabId : null, otherTabCount: tabs.filter((tab) => !isMovableTabKind(tab.kind)).length };
    },
    panelOpen: sidePanelOpen,
    setPanelOpen: onSidePanelOpenChange,
  });
  panelOwnerRef.current = panelOwner;

  // Register live sub-agent activity without opening the panel.
  useEffect(() => {
    let sawLiveSpawn = false;
    for (const spawn of subAgentSpawns) {
      const key = `${currentSessionId}:${spawn.spawnId}`;
      if (seenSubAgentSpawnKeysRef.current.has(key)) continue;
      seenSubAgentSpawnKeysRef.current.add(key);
      if (!spawn.restored) sawLiveSpawn = true;
    }
    if (!sawLiveSpawn) return;
    workspaceTabs.ensureContainerTab("subagent");
  }, [currentSessionId, subAgentSpawns, workspaceTabs]);

  // Key side-chat requests only on nonce to prevent tab changes reopening the panel; refs keep browser registrations stable.
  const browserTabHostRef = useRef({ workspaceTabs, currentSessionId, onSidePanelOpenChange });
  useLayoutEffect(() => {
    browserTabHostRef.current = { workspaceTabs, currentSessionId, onSidePanelOpenChange };
  }, [workspaceTabs, currentSessionId, onSidePanelOpenChange]);
  useEffect(() => registerBrowserTabHost(api, {
    sessionId: () => browserTabHostRef.current.currentSessionId ?? null,
    hasTab: (tabId) => browserTabHostRef.current.workspaceTabs.tabs.some((tab) => tab.id === tabId),
    openAgentTab: (url, requestId, active, owner) => {
      browserTabHostRef.current.workspaceTabs.openAgentBrowserTab(url, requestId, active, owner);
    },
    openLinkTab: (url, openerTabId, active) => browserTabHostRef.current.workspaceTabs.openBrowserTabAt(url, openerTabId, active),
    selectTab: (tabId) => {
      browserTabHostRef.current.workspaceTabs.setActiveTabId(tabId);
    },
    // Showing selects the page and opens a closed panel, like the window's own activate, without moving focus. The agent's
    // show (its select of its own page) applies only while this chat is that conversation, so a conversation running in the
    // background never changes what this pane shows.
    showTab: (tabId, forSessionId) => {
      const host = browserTabHostRef.current;
      if (forSessionId !== null && forSessionId !== host.currentSessionId) return;
      host.workspaceTabs.setActiveTabId(tabId);
      host.onSidePanelOpenChange(true);
    },
    closeTab: (tabId) => browserTabHostRef.current.workspaceTabs.closeTab(tabId),
  }), [api]);

  const sideChatOpenNonce = sideChatOpenRequest?.nonce;
  const openSideChatTabRef = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    openSideChatTabRef.current = () => {
      workspaceTabs.ensureContainerTab("side-chat");
      onSidePanelOpenChange(true);
    };
  }, [workspaceTabs, onSidePanelOpenChange]);
  useEffect(() => {
    if (sideChatOpenNonce === undefined) return;
    openSideChatTabRef.current();
  }, [sideChatOpenNonce]);

  useEffect(() => {
    if (previewModel.targets.length === 0) {
      setSelectedPreviewId(null);
      return;
    }
    if (selectedPreviewId && previewTargetIds.has(selectedPreviewId)) return;
    setSelectedPreviewId(previewModel.targets[0]?.id ?? null);
  }, [previewModel.targets, previewTargetIds, selectedPreviewId]);

  const hasActiveStreamingEntry = useMemo(
    () => visibleEntries.findLastIndex((entry) => "streaming" in entry && entry.streaming === true) !== -1,
    [visibleEntries],
  );

  const turnSummaryByTurnStart = useMemo(() => indexTurnSummaries(previewEntries), [previewEntries]);

  const windowed = !viewMode && !!currentSessionId;
  const { scrollViewportRef, showJumpToBottom, scrollChatToBottom } = useChatScroll({
    view: transcriptView,
    entries,
    currentSessionId,
    chatEndRef,
    viewMode,
    searchOpen,
    searchQuery: searchHighlight,
    searchCase,
    searchMatches,
    searchIdx,
    windowed,
    hidden,
    revealMessage,
    onMessageRevealHandled,
  });

  useTranscriptInteractions(transcriptView, scrollViewportRef,
    hidden || !!viewMode || pendingApprovals.length > 0 || hasAskQuestions || sessionChangePending === true);

  const historyBusy = !windowed || streaming || editBusy || !!openingSession || !!sessionChangePending
    || searchOpen || revealMessage?.sessionId === currentSessionId || hasAskQuestions || pendingApprovals.length > 0;
  const parked = useIdleTranscript({
    view: transcriptView, viewport: scrollViewportRef, historyProtection, hidden,
    readingHistory: showJumpToBottom || !!laterMessages,
    busy: historyBusy,
  });
  const canPage = !historyBusy && !hidden;

  const { forkToast, handleEnterView, handleExitView, handleBranchFrom } = useCheckpointView({
    api,
    currentSessionId,
    // Checkpoint callbacks can outlive many scroll windows. Only the count is needed.
    entryCount: entries.length,
    streaming,
    hasActiveStreamingEntry,
    onLoadSession,
    onContinueFromLastUser,
    setViewMode,
    scrollChatToBottom,
  });

  // Memoize the guide-channel object because the queue hook registers shortcuts against its identity.
  const messageQueueGuide = useMemo(
    () => ({ inject: onGuide }),
    [onGuide],
  );
  // /allow proposes a choice to the app-owned approval dock instead of sending to the model.
  const chatSubmitBlocked = pendingApprovals.length > 0;
  const canSubmitApprovalSentence = approvalSentenceInterceptSubmit !== undefined
    && appSource === undefined && isApprovalSentenceInput(question);
  // Another computer can do the next message. It gets the text and nothing else, so a draft with more in it is held back.
  const { choice: workChoice, jobs: givenJobs, give: giveWork, refusal: workRefusal } = useGivenWork(api, currentSessionId);
  const onlyText = attachments.length === 0 && appSource === undefined;
  const canGiveWork = workChoice.gone === null && workChoice.worker?.state === "connected" && onlyText;
  const givingHeldBack = workChoice.worker !== null && !canGiveWork;
  const interceptSubmit = useCallback((text: string): boolean => {
    if (approvalSentenceInterceptSubmit?.(text)) return true;
    if (!canGiveWork || !text.trim()) return false;
    void giveWork(text).then((refused) => {
      if (refused) setQuestion((current) => current ? `${refused.text}\n\n${current}` : refused.text);
    });
    return true;
  }, [approvalSentenceInterceptSubmit, canGiveWork, giveWork, setQuestion]);
  const shownJobs = useRef(givenJobs.length);
  useEffect(() => {
    if (givenJobs.length > shownJobs.current) scrollChatToBottom("smooth");
    shownJobs.current = givenJobs.length;
  }, [givenJobs.length, scrollChatToBottom]);
  const {
    store: messageQueueStore,
    hasUnsentQueueInput,
    handleComposerSend,
    sendSuggestion,
    sendOtherMode,
    sendNow: handleMessageQueueSendNow,
    handleQueueShortcut,
    streaming: composerStreaming,
    stopping: composerStopping,
    held: queueHeld,
    paused: queuePaused,
    notice: queueNotice,
    queueDraftOverLimit,
    refusedDrafts,
    canRestoreDraft,
    restoreRefusedDraft,
    resume: resumeQueue,
    clear: clearQueue,
  } = useConversationInput({
    command: api.chatQueueInput,
    subscribe: api.onChatQueueUpdated,
    answerStopping: useContext(AnswerStoppingContext),
    busyEnterMode,
    registerQueueTestSeam: true,
    composerRef,
    currentSessionId,
    question,
    appSource,
    draftIdentity,
    attachments,
    attachmentNCounter,
    setQuestion,
    setAttachments,
    restoreAppDraft,
    onAsk,
    // The turn that runs here gets nothing that was written for another computer.
    guide: workChoice.worker ? undefined : messageQueueGuide,
    onAbort,
    isSubmitLocked,
    isDepartureLocked: chatSubmitBlocked ? undefined : isDepartureLocked,
    onQueueInterrupt,
    interceptSubmit: sessionChangePending ? undefined : interceptSubmit,
    draftInterceptedOnSubmit: canSubmitApprovalSentence || canGiveWork,
    chatSubmitBlocked: sessionChangePending || chatSubmitBlocked || givingHeldBack,
  });
  useLayoutEffect(() => {
    if (!unsentQueueInputReader) return;
    unsentQueueInputReader.current = hasUnsentQueueInput;
    return () => { unsentQueueInputReader.current = null; };
  }, [hasUnsentQueueInput, unsentQueueInputReader]);
  useLayoutEffect(() => {
    if (!sendSuggestionRef) return;
    sendSuggestionRef.current = sendSuggestion;
    return () => { sendSuggestionRef.current = null; };
  }, [sendSuggestion, sendSuggestionRef]);

  // Clear queued messages only after the host confirms a conversation rewind.
  const [rewindEntryIdx, setRewindEntryIdx] = useState<number | null>(null);
  const handleReturnHere = useCallback(async (idx: number) => {
    setRewindEntryIdx(idx);
    return { ok: false };
  }, []);
  const handleRestore = useCallback(async (mode: RewindMode) => {
    if (rewindEntryIdx === null || streaming) return { ok: false };
    const result = await onReturnHere(rewindEntryIdx, mode);
    if (result.ok) {
      if (mode !== "code") clearQueue();
    }
    setRewindEntryIdx(null);
    return result;
  }, [onReturnHere, clearQueue, rewindEntryIdx, streaming]);
  useEffect(() => { setRewindEntryIdx(null); }, [currentSessionId]);

  const handleInsertSlashCommand = useCallback((cmd: string) => {
    if (isInputLocked?.()) return;
    setQuestion((prev) => (prev ? `${prev}${cmd} ` : `${cmd} `));
  }, [isInputLocked, setQuestion]);

  const handleBottomSend = useCallback(() => {
    // The click is the gesture: capture its one-shot keyboard intent now.
    handleComposerSend(captureComposerKeyboardIntent());
  }, [handleComposerSend]);

  const runtimeImageAttachmentProvider = subscriptionRuntimePolicy
    ? subscriptionRuntimePolicy.imageAttachmentProvider
    : subscriptionImageAttachmentProvider;
  const runtimeFileAttachmentProvider = subscriptionRuntimePolicy
    ? subscriptionRuntimePolicy.fileAttachmentProvider
    : subscriptionFileAttachmentProvider;
  const runtimeUnavailableProvider = subscriptionRuntimePolicy
    ? subscriptionRuntimePolicy.unavailableProvider
    : subscriptionUnavailableProvider;
  const runtimePendingProvider = subscriptionRuntimePolicy
    ? subscriptionRuntimePolicy.pendingProvider
    : subscriptionPendingProvider;
  const attachmentUnavailableProvider = subscriptionRuntimePolicy?.provider
    ?? runtimeImageAttachmentProvider
    ?? runtimeFileAttachmentProvider
    ?? "subscription";
  const emitAttachmentUnavailable = useCallback(() => {
    onAttachmentWarning?.(t("app.subscriptionAttachmentUnsupported", {
      provider: attachmentUnavailableProvider,
    }));
  }, [attachmentUnavailableProvider, onAttachmentWarning, t]);
  const emitImageAttachmentLimitExceeded = useCallback(() => {
    onAttachmentWarning?.(t("app.subscriptionImageAttachmentLimitExceeded", {
      provider: attachmentUnavailableProvider,
    }));
  }, [attachmentUnavailableProvider, onAttachmentWarning, t]);
  const emitPastedTextClipped = useCallback((info: { keptChars: number; totalChars: number }) => {
    onAttachmentWarning?.(t("app.pastedTextClipped", {
      keptChars: info.keptChars,
      totalChars: info.totalChars,
    }));
  }, [onAttachmentWarning, t]);

  const emitAttachmentRejected = useCallback((rejections: readonly AttachmentRejection[]) => {
    onAttachmentWarning?.(attachmentRejectionMessage(rejections));
  }, [onAttachmentWarning]);
  const { handleAttach, handleDropFiles, attachPastedText, attachImage } = useAttachmentPicker({
    attachmentNCounter,
    trackStaging,
    isAttachmentLocked: isSubmitLocked,
    setAttachments,
    setQuestion,
    composerRef,
    onAttachmentRejected: emitAttachmentRejected,
    imagesEnabled: subscriptionRuntimePolicy ? subscriptionRuntimePolicy.imagesEnabled : settingsLoaded !== false && runtimeImageAttachmentProvider === undefined,
    filesEnabled: subscriptionRuntimePolicy ? subscriptionRuntimePolicy.filesEnabled : settingsLoaded !== false && runtimeFileAttachmentProvider === undefined,
    imageAttachmentLimits: subscriptionRuntimePolicy?.imageAttachmentLimits,
    onAttachmentUnavailable: emitAttachmentUnavailable,
    onImageAttachmentLimitExceeded: emitImageAttachmentLimitExceeded,
    onPastedTextClipped: emitPastedTextClipped,
  });

  // What comes back is looked at here, so the next message goes to this computer again.
  const { choose: chooseWorker } = workChoice;
  const putJobResult = (text: string): boolean => {
    const attached = attachPastedText(text);
    if (attached) chooseWorker(null);
    return attached;
  };

  // Register the composer once per group through refs.
  const attachPastedTextRef = useRef(attachPastedText);
  attachPastedTextRef.current = attachPastedText;
  const attachImageRef = useRef(attachImage);
  attachImageRef.current = attachImage;
  const conversationHiddenRef = useRef(hidden);
  conversationHiddenRef.current = hidden;
  useEffect(() => {
    if (chatGroupId === undefined) return undefined;
    return registerComposerTarget({
      groupId: chatGroupId,
      kind: "conversation",
      attach: (text) => attachPastedTextRef.current(text),
      attachImage: (base64) => attachImageRef.current(base64),
      available: () => !conversationHiddenRef.current && !isSubmitLocked?.(),
      element: () => chatViewRootRef.current?.querySelector<HTMLElement>('[data-composer-surface="main"]') ?? null,
    });
  }, [chatGroupId, isSubmitLocked]);
  // Side-panel terminal blocks attach to the group's last-used composer, including side chat.
  const attachFromSidePanel = useCallback(
    (text: string) => (chatGroupId === undefined ? attachPastedText(text) : attachToComposer(text, { fromGroup: chatGroupId })),
    [chatGroupId, attachPastedText],
  );

  const ringSlot = useMemo(() => {
    // Subscription runtimes have no verified API billing/context contract; do not present disabled projections as zero limits.
    if (usageAvailable === false) return null;
    return (
      <TokenProgressRing
        used={usedTokens}
        budget={effectiveBudget}
        contextBudget={contextBudget}
        tpmLimit={tpmLimit}
        costEstimate={costEstimate}
        costClass={costBadgeClass}
      />
    );
  }, [contextBudget, costBadgeClass, costEstimate, effectiveBudget, tpmLimit, usageAvailable, usedTokens]);

  const inputStatusRow = useInputStatusRow(api, currentSessionId, conversationModel?.view);
  const onOpenModelSettings = useCallback(() => onOpenSettings("llm"), [onOpenSettings]);
  const onOpenInputPermissions = useCallback(() => onOpenSettings("permissions"), [onOpenSettings]);

  // Composer-dock questions stay visible independently of transcript scrolling.
  useEffect(() => {
    if (!streaming) return;
    const handler = (e: KeyboardEvent) => {
      if (matchesShortcut("chat.stopWithCopyKey", e) || matchesShortcut("chat.stopWithControlC", e)) {
        const sel = window.getSelection();
        if (holdsSelection() || (sel && sel.toString().length > 0)) return; // Preserve native Ctrl+C in inputs, textareas and contenteditable elements.
        const target = e.target as HTMLElement;
        const isEditable =
          target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable;
        if (isEditable) return;
        e.preventDefault();
        void onAbort();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [streaming, onAbort]);

  const { records: scheduleRunRecords, runnableRoutineIds } = useScheduleRunRecords(api, currentSessionId, onOpenRoutine !== undefined);

  const [transcriptOverlayHost, setTranscriptOverlayHost] = useState<HTMLDivElement | null>(null);
  // Draft edits rerender this view. Keep the transcript's prop groups stable
  // so typing alone doesn't trigger a new window measurement and row pass.
  const paged = !!earlierMessages || !!laterMessages;
  const transcriptWindow = useMemo(() => windowed
    ? { viewport: scrollViewportRef, hidden, paged, transfer: api.transcriptTransfer, overlayHost: transcriptOverlayHost }
    : undefined, [windowed, scrollViewportRef, hidden, paged, api.transcriptTransfer, transcriptOverlayHost]);
  const transcriptEdit = useMemo(() => ({ editBusy, onEditSave }), [editBusy, onEditSave]);
  const transcriptSearch = useMemo(
    () => ({ searchOpen, searchMatches, searchMatchSet, searchIdx, searchHighlight }),
    [searchOpen, searchMatches, searchMatchSet, searchIdx, searchHighlight],
  );
  const transcriptActions = useMemo(
    () => ({ starredMessages, onFork, onReturnHere: handleReturnHere, onToggleStar, onRetryEffort, handleEnterView, handleBranchFrom }),
    [starredMessages, onFork, handleReturnHere, onToggleStar, onRetryEffort, handleEnterView, handleBranchFrom],
  );
  const transcriptEntries = parked ? null : (
    <TranscriptRenderer
      view={transcriptView}
      windowing={transcriptWindow}
      observeTerminal={!hidden}
      entries={visibleEntries}
      scheduleRunRecords={viewMode ? undefined : scheduleRunRecords}
      onOpenRoutine={onOpenRoutine}
      onRunRoutine={api.triggerRoutineNow}
      runnableRoutineIds={runnableRoutineIds}
      streaming={streaming}
      currentSessionId={currentSessionId}
      viewMode={viewMode}
      edit={transcriptEdit}
      search={transcriptSearch}
      actions={transcriptActions}
      turnSummaryByTurnStart={turnSummaryByTurnStart}
      activeVendor={activeVendor}
      showTokenCostBadge={usageAvailable !== false}
      debugStreamEnabled={debugStreamEnabled}
      processingDisplayLevel={processingDisplayLevel}
      onPreviewTarget={handlePreviewTarget}
      renderAfterUserMessage={renderAfterUserMessage}
    />
  );

  return (
    <PageOpenerContext.Provider value={pageOpener}>
    <div
      ref={handleChatViewRootRef}
      className="relative flex min-h-0 min-w-0 w-full flex-1 flex-row overflow-hidden"
      data-testid={TEST_IDS.chatViewRoot}
    >
      <div
        className="@container/chat-transcript relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden [container-type:size]"
        data-testid="chat-main-column"
        {...composerDropZone}
      >

      <div ref={transcriptStageRef} data-testid="chat-transcript-stage" className="relative min-h-0 min-w-0 max-w-full flex-1 overflow-hidden">
      <div className="grid h-full min-h-0 min-w-0 grid-cols-1">
      <div ref={windowed ? setTranscriptOverlayHost : undefined} className="relative min-h-0 min-w-0 overflow-hidden">
      {/* Checkpoint view-mode banner — sticky at the top of the chat scroll area */}
      <ViewModeBanner viewMode={viewMode} onExit={() => { void handleExitView(); }} />
      {/* Fork-success toast — auto-dismisses after 3 s */}
      {forkToast && (
        <div
          data-testid="fork-toast"
          className={`${chatSurface()} sticky top-0 z-30 mx-3 mt-2 px-3 py-2 text-micro text-foreground`}
        >
          {forkToast}
        </div>
      )}
      {currentSessionKind === "routine" && (
        <div
          data-testid="current-session-kind-banner"
          className={`${chatSurface()} sticky top-0 z-20 mx-3 mt-2 px-3 py-2 text-micro text-action-view`}
        >
          <span className="font-medium">{t("chatView.routineSessionLabel")}</span>
          {currentSessionTitle ? <span className="ml-2 text-muted-foreground">{currentSessionTitle}</span> : null}
        </div>
      )}
      <ChatTranscript
        earlierMessages={canPage ? earlierMessages : undefined}
        laterMessages={canPage ? laterMessages : undefined}
        scrollViewportRef={scrollViewportRef}
        readingColumnClass={readingColumnClass}
        loadedSkills={loadedSkills}
        visibleEntries={visibleEntries}
        hasApiKey={hasApiKey}
        hasAskQuestions={hasAskQuestions}
        suggestedRepliesActive={suggestedRepliesActive}
        resumeProgress={resumeProgress}
        transcriptEntries={<>
          {windowed ? <ContentSearchContext.Provider value={{ query: searchHighlight, sensitive: searchCase }}>
            {transcriptEntries}
          </ContentSearchContext.Provider> : transcriptEntries}
          {trailingMemoryNotices.length > 0 ? renderMemoryNotices(trailingMemoryNotices) : null}
          {givenJobs.map((job) => {
            // Connected with a new key, the same computer has a new id.
            const again = workChoice.workers.find(({ name, state, folders }) => name === job.computerName && state === "connected" && folders.some(({ id }) => id === job.folder.id));
            return (
              <GivenJobCard
                key={job.id}
                given={job}
                worker={workChoice.workers.find(({ computerId }) => computerId === job.computerId)}
                api={api.ownComputers}
                onGiveAgain={again ? () => {
                  chooseWorker(again.computerId, job.folder.id);
                  setQuestion((draft) => draft ? `${job.text}\n\n${draft}` : job.text);
                } : undefined}
                onUseResult={putJobResult}
              />
            );
          })}
        </>}
        chatEndRef={chatEndRef}
        streaming={streaming}
        emptyState={
          emptyConversation && hasApiKey === true && givenJobs.length === 0 ? (
            <SuggestedTasksPanel onChoose={handleChooseSuggestedTask} />
          ) : null
        }
      />
      {(laterMessages ? canPage && laterMessages.latest : showJumpToBottom) && (
        <Button
          type="button"
          variant="outline"
          className="absolute bottom-4 right-5 z-20    shadow-(--depth-plane)"
          onClick={() => {
            if (laterMessages && historyProtection?.current?.()) return;
            laterMessages?.latest?.();
            scrollChatToBottom("smooth");
          }}
          data-testid="jump-to-bottom"
        >
          <ChevronDown className="mr-1 h-3.5 w-3.5" />
          {t("chatView.jumpToBottom")}
        </Button>
      )}
      </div>
      </div>
      </div>
      <ChatComposerDock
        dockColumnClass={dockColumnClass}
        notices={<>
          <ResumeProgressNotice opening={openingSession} progress={resumeProgress} />
          <InterruptedTurnBanner
            offer={interruptedOffer}
            onContinue={() => {
              if (!currentSessionId || !onContinueFromLastUser) return;
              // "resume" appends a new user row ("Continue") after the interrupted answer; "rerun" re-asks the user's own last message,
              // already on screen.
              void onContinueFromLastUser(
                currentSessionId,
                interruptedOffer === "resume" ? { userBubble: t("chatView.interruptedTurnContinue") } : undefined,
              );
            }}
          />
          {appDraftSuggestion ? <AppDraftBanner {...appDraftSuggestion}
            onReplace={() => { if (isSubmitLocked?.()) return; appDraftSuggestion.onReplace(); composerRef.current?.focus(); }}
            onDismiss={() => { if (isSubmitLocked?.()) return; appDraftSuggestion.onDismiss(); composerRef.current?.focus(); }}
          /> : null}
          {memoryFix && visibleEntries.length === 0 ? <MemoryFixCard memory={memoryFix} onDismiss={onDismissMemoryFix} /> : null}
          <ComposerContextNotice percent={contextOverflowPct} autoCompactEnabled={autoCompactEnabled} />
          {typeof tpmPct === "number" && typeof tpmLimit === "number" && tpmPct >= 0.80 && (
            <div className={`${chatSurface({ edge: "quiet", elevation: "flat" })} mb-2 flex min-w-0 flex-wrap items-center gap-2 px-3 py-2 text-micro ave-mark-warning`} role="status" aria-live="polite">
              <span className="font-medium">{t("chatView.tpmUsagePercent", { pct: Math.round(tpmPct * 100), used: formatTokensExact(usedTokens), limit: formatTokensExact(tpmLimit) })}</span>
              <span>{t(tpmPct >= 0.95 ? "chatView.tpmOverflowWarning" : "chatView.tpmNearingWarning")}</span>
            </div>
          )}
        </>}
        workerChoice={<WorkerChoice choice={workChoice} onlyText={onlyText} refusal={workRefusal} />}
        givesWork={workChoice.worker !== null}
        emptyConversation={emptyConversation}
        onOpenSettings={onOpenSettings}
        setup={chatSetup(activeChatModel, hasApiKey)}
        onChooseModel={onChooseModel}
        workflowApi={workflowApi}
        api={api}
        currentSessionId={currentSessionId}
        workspaceChanges={workspaceChanges}
        onRevealChangedFile={handleRevealChangedFile}
        messageQueueStore={messageQueueStore}
        queueHeld={queueHeld}
        queuePaused={queuePaused}
        queueNotice={queueNotice}
        queueDraftOverLimit={queueDraftOverLimit}
        refusedDrafts={refusedDrafts}
        canRestoreDraft={canRestoreDraft && !sessionChangePending}
        onRestoreDraft={restoreRefusedDraft}
        onQueueResume={resumeQueue}
        onMessageQueueSendNow={handleMessageQueueSendNow}
        onMessageQueueShortcut={handleQueueShortcut}
        busyEnterMode={composerStopping ? "queue" : busyEnterMode ?? "steer"}
        onSendOtherMode={sendOtherMode}
        question={question}
        promptHistory={promptHistory}
        statusBar={statusBar}
        composerRef={composerRef}
        setQuestion={setQuestion}
        attachments={attachments}
        setAttachments={setAttachments}
        attachmentNCounter={attachmentNCounter}
        onComposerSend={handleComposerSend}
        sessionChangePending={sessionChangePending}
        departurePending={departurePending}
        isInputLocked={isInputLocked}
        isAttachmentLocked={isSubmitLocked}
        trackStaging={trackStaging}
        acceptsPendingDraft={acceptsPendingDraft}
        newChatNotice={newChatNotice}
        composerSubmitBlocked={((chatSubmitBlocked || queueHeld) && !canSubmitApprovalSentence && !canGiveWork) || givingHeldBack}
        suggestedReplies={suggestedReplies}
        commandActions={commandActions}
        plugins={plugins}
        onSelectPlugin={onSelectPlugin}
        hasApiKey={hasApiKey}
        viewMode={viewMode}
        streaming={composerStreaming}
        onInsertSlashCommand={handleInsertSlashCommand}
        onRunMcpPrompt={onRunMcpPrompt}
        onRunPluginPrompt={onRunPluginPrompt}
        slashPickerOpen={slashPickerOpen}
        onSlashPickerOpenChange={onSlashPickerOpenChange}
        ringSlot={ringSlot}
        onImageAttachmentUnavailable={emitAttachmentUnavailable}
        onImageAttachmentLimitExceeded={emitImageAttachmentLimitExceeded}
        onAttach={handleAttach}
        onDropFiles={handleDropFiles}
        onComposerWarning={onAttachmentWarning}
        subscriptionRuntimePolicy={subscriptionRuntimePolicy}
        subscriptionImageAttachmentProvider={runtimeImageAttachmentProvider}
        subscriptionFileAttachmentProvider={runtimeFileAttachmentProvider}
        settingsLoaded={settingsLoaded}
        subscriptionUnavailableProvider={runtimeUnavailableProvider}
        subscriptionPendingProvider={runtimePendingProvider}
        llmVendor={llmVendor}
        llmModel={llmModel}
        llmRouteModalities={llmRouteModalities}
        rolePresets={rolePresets}
        activePresetId={activePresetId}
        onSelectPreset={setActivePresetId}
        onBottomSend={handleBottomSend}
        onCancel={onAbort}
        enableThinkingChat={enableThinkingChat}
        reasoningAvailable={reasoningAvailable}
        onToggleThinking={toggleThinking}
        inputStatusRow={inputStatusRow}
        onOpenModelSettings={onOpenModelSettings}
        onOpenPermissions={onOpenInputPermissions}
        onOpenApprovalQueue={onOpenApprovalQueue}
        pendingApprovals={pendingApprovals}
        waitsAtComputer={waitsAtComputer}
        askQuestions={askQuestions}
        onResolveAskQuestion={onResolveAskQuestion}
        activeProject={activeProject}
        workspaceProjects={workspaceProjects}
        projectName={projectName}
        onNewChatForProject={onNewChatForProject}
        onProjectError={onProjectError}
        projectSelectorOpen={projectSelectorOpen}
        onProjectSelectorOpenChange={(open) => {
          if (!open || !isDepartureLocked?.()) setProjectSelectorOpen(open);
        }}
      />
      {/* This conversation's approval card, floating over its own composer.
          The pane frame around this view is the dock's scope: the composer it
          covers goes inert, the tile next door does not. */}
      <RewindDialog
        open={rewindEntryIdx !== null}
        onCancel={() => setRewindEntryIdx(null)}
        onRestore={handleRestore}
      />
      <ApprovalDock
        queue={pendingApprovals}
        conversationLabel={approvalConversationLabel}
        {...(approvalConversationUntitled ? {} : { conversationTitle: approvalConversationTitle })}
        proposedChoice={
          approvalHead !== null && approvals.proposal?.requestId === approvalHead.id
            ? approvals.proposal.choice
            : null
        }
        onDecide={handleApprovalDecision}
        onOpenPermanentDeny={approvals.openPermanentDeny}
        interactionLocked={approvalHead !== null && approvals.lockedRequestId === approvalHead.id}
        reviewerSuggestion={approvals.reviewerSuggestion}
      />
      </div>
      {columns.thumbnailVisible && (!inFrame || panelHost) ? (() => {
        const column = <aside style={{ width: CHAT_THUMBNAIL_WIDTH, order: 1 }} className="flex min-h-0 shrink-0 self-stretch overflow-hidden border-l" data-testid="chat-thumbnail-column">
          <ChatThumbnailColumn api={api} sessionId={currentSessionId} workspaceTabs={workspaceTabs} visible={!hidden}
            onOpenTab={(tabId) => {
              if (workspaceTabs.hasTab(tabId)) {
                workspaceTabs.setActiveTabId(tabId);
                onSidePanelOpenChange(true);
              } else {
                if (!surfaceMoves || chatGroupId === undefined) return;
                surfaceMoves.tabToSide(tabId, chatGroupId);
              }
            }}
            onCloseTab={closeBrowserTab} />
        </aside>;
        return panelHost ? createPortal(column, panelHost) : column;
      })() : null}
      {toolActivity ? (() => {
        // Inside a frame the panel waits for the slot to commit: rendering it inline for one pass and portaling it on the next
        // would remount the whole panel (a portal and a host element are different fiber kinds).
        if (inFrame && !panelHost) return null;
        const wrapper = (
        <DockedPanelColumn
          ref={dockedPanelMotionRef}
          id="chat-side-panel"
          testId="chat-side-panel-motion"
          motion={dockedPanelMotion}
          shouldOpen={dockedPanelShouldOpen}
          width={dockedPanelWidth}
          mode={panelLayout.mode}
          overlayBottom={panelOverlayBottom}
        >
          <ChatSidePanel
            api={api}
            pendingApprovals={pendingApprovals}
            visible={dockedPanelShouldOpen && !hidden}
            {...(chatGroupId !== undefined ? { chatGroupId } : {})}
            sessionId={currentSessionId}
            targets={previewModel.targets}
            files={previewModel.files}
            changes={workspaceChanges}
            revealRequest={fileReveal?.sessionId === currentSessionId ? fileReveal.request : null}
            onReference={(reference) => { composerRef.current?.insertFileReference(reference); }}
            onFileReference={(path) => {
              // The row that asked reports what did not happen: no composer to take it, or a composer that refused it.
              const composer = composerRef.current;
              return composer ? composer.insertFileMention(path).inserted : "no-composer";
            }}
            selectedId={selectedPreviewId}
            onSelect={setSelectedPreviewId}
            workspaceTabs={workspaceTabs}
            subAgentSpawns={subAgentSpawns}
            width={dockedPanelWidth}
            minWidth={panelLayout.min}
            maxWidth={panelLayout.max}
            onWidthChange={handleSidePanelWidthChange}
            onWidthCommit={handleSidePanelWidthCommit}
            resizeElementRef={dockedPanelMotionRef}
            onClose={() => onSidePanelOpenChange(false)}
            sideChatOpenRequest={sideChatOpenRequest}
            onSessionsChanged={onSessionsChanged}
            sideChatPendingAnswer={sideChatPendingAnswer}
            sideChatWorking={sideChatWorking}
            activity={toolActivity}
            onOpenActivityItem={routeActivityItem}
            onOpenActivityItemPinned={routeActivityItemPinned}
            onOpenActivityItemInSystemApp={openActivityItemInSystemApp}
            onAttachText={attachFromSidePanel}
            className="relative flex shrink-0"
          />
        </DockedPanelColumn>
        );
        // Inside a frame the panel is the tile's guest, not this view's — see `PaneFrame`'s panel slot.
        return panelHost ? createPortal(wrapper, panelHost) : wrapper;
      })() : null}
    </div>
    </PageOpenerContext.Provider>
  );
}
