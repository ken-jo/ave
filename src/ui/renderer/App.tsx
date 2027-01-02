import { ProxyWidenedNotice } from "./components/ProxyWidenedNotice.js";
import { isRemoteMainWindow, isSecondaryMainWindow, viewRefusedFromAfar } from "./utils/main-window-role.js";
import { isChatNewResetUnavailable, isRefusedChatHistory, type LiveChatHistory } from "../../shared/chat-history-types.js";
import { pendingComposerOffer, settleComposerOffer, type PendingComposerOffer } from "./components/project-home/composer-offer.js";
import type { ChatMessageRevealRequest } from "./hooks/use-chat-scroll.js";
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { conversationDeleteError } from "./utils/conversation-delete-error.js";
import { discardDeletedSessionDrafts } from "./state/refused-conversation-drafts.js";
import { registerProjectAdded, registerProjectListRefresh } from "./utils/project-list-signal.js";
import { useTranslation } from "../../i18n/react.js";
import { MAIN_CHAT_GROUP_ID, MAX_CHAT_GROUPS } from "../../contract/app-contract.js";
import { CrashNotice } from "./components/CrashNotice.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { disposeLiveTerminal } from "./preview/live-terminal-registry.js";
import { TooltipProvider } from "../../components/ui/tooltip.js";
import { ThemeProvider } from "./theme/index.js";
import { OverlayContextProvider, type OverlayItem } from "./context/OverlayContext.js";
import { OnboardingSurfaceVisibilityContext } from "../../components/ui/modal-presence.js";
import { OwnComputerRequestNotice } from "./components/OwnComputerRequestNotice.js";
import { ReleaseNotice } from "./components/ReleaseNotice.js";
import type { ReleaseScenarioId } from "../../shared/tour-contract.js";
import { CustomTitleBar } from "./components/CustomTitleBar.js";
import { ArtifactShareDialog } from "./artifact-share/ArtifactShareDialog.js";
import { MainToolbar } from "./MainToolbar.js";
import { SubAgentConversationDialog } from "./dialogs/SubAgentConversationDialog.js";
import { Sidebar, type SidebarLaunchKind } from "./components/Sidebar.js";
import { MarketplaceAnnouncementBanner } from "./components/MarketplaceAnnouncementBanner.js";
import { IdleMemoryNotice } from "./components/IdleMemoryNotice.js";
import { DeprecatedModelNotice, RetiredProviderNotice } from "./components/RetiredProviderNotice.js";
import { NoticeLiveRegion, NoticeToast } from "./components/StatusBar.js";
import { FLOATING_LANE_ITEM_WIDTH } from "./components/FloatingRightLane.js";
import { QueueCountBadge } from "./components/QueueCountBadge.js";
import { PendingAnswerDot } from "./components/PendingAnswerDot.js";
import { DevToolsPanel } from "./components/DevToolsPanel.js";
import { DevComponentLabels } from "./components/DevComponentLabels.js";
import { UnifiedSearchPanel } from "./components/UnifiedSearchPanel.js";
import { McpAppPanelContent } from "./components/McpAppPanelContent.js";
import { setConversationTaken } from "./state/refused-conversation-drafts.js";
import { ChatGroupSession, type CreatedChat, type ChatGroupEnvironment, type HeldConversation } from "./components/ChatGroupSession.js";
import { ChatGroupSessionRegistry, useChatGroupSessionMetadata, useTileSessions, tileHoldingSession, pruneGroupRequests, overlayCardTile, pendingAnswers as selectPendingAnswers, workingSessionIds as selectWorkingSessionIds, type OverlayCardPlacement, type NewChatOpening } from "./components/chat-group-session-registry.js";
import { leafIds } from "./components/pane-tree.js";
import type { ChatEntry } from "../../lib/chat-stream-state.js";
// One mounted singleton per away display mode; empty slots render nothing.
import { McpAppPipPanel } from "./components/McpAppPipPanel.js";
import { McpAppFullscreenPanel } from "./components/McpAppFullscreenPanel.js";
import { MemoryView } from "./components/MemoryView.js";
import { MemoryViewWin32 } from "./components/MemoryViewWin32.js";
import { SchedulePanel } from "./components/schedule/SchedulePanel.js";
import { WorkBoardPanel, type WorkBoardRequest } from "./components/WorkBoardPanel.js";
import { HomeDashboard } from "./components/project-home/HomeDashboard.js";
import { workApprovalActions } from "./components/work-approvals/approval-actions.js";
import { StarredView } from "./components/StarredView.js";
import { SettingsInlineView } from "./SettingsInlineView.js";
import { PageShell } from "./components/PageShell.js";
import type { ConversationRowActions, ProjectRowActions } from "./components/sidebar/ProjectTree.js";
import { WebSurfaceLayer } from "./components/WebSurfaceLayer.js";
import { PaneChatNavigationProvider, type PaneChatNavigation } from "./context/PaneChatNavigationContext.js";
import { prunePaneChats, releaseRailChat } from "./hooks/use-side-chat.js";
import { subscribeMainLayoutChange, terminalCwd } from "./preview/main-layout-restore.js";
import { SurfacePane, surfacePaneChatGroup } from "./components/MainSurfacePanels.js";
import type { SideChatOpenRequest, SideChatRuntime } from "./components/SideChatView.js";
import { SURFACE_KIND_OF_VIEW, VIEW_OF_SURFACE_KIND, isToolMainSurface, useMainSurfaces, type ToolMainSurface } from "./preview/main-surfaces.js";
import { endConversationPanel, parkedPanelOwner, parkedPanels, removeParkedTab, selectParkedTab, subscribeParkedPanels } from "./preview/conversation-panels.js";
import { SurfaceMovesContext, activateSideTab, getSideTabsSink, isMovableTabKind, type SurfaceDragPayload, type SurfaceMoves } from "./preview/surface-moves.js";
import { latestUnreadTerminal, markTerminalRead, useTerminalAttentionWatcher } from "./preview/terminal-attention.js";
import { forgetActiveSurface, showActiveSurface, subscribeSurfaceClosed, updateActiveSurface, useReportActiveSurface, type ActiveSurface } from "./preview/active-surface.js";
import { registerBrowserTabHost } from "./preview/agent-browser-bridge.js";
import { connectBrowserObservations } from "./preview/browser-observation-bridge.js";
import { AgentBrowserPipLayer } from "./preview/AgentBrowserPipLayer.js";
import { attachToComposer } from "./preview/composer-targets.js";
import { FolderView } from "./components/folder-view/FolderView.js";
import { stageTerminalCommand } from "./preview/live-terminal-registry.js";
import { handleFolderViewAtRequests, handleSettingsSectionRequests, handleTerminalAtRequests, installCommandAt } from "./utils/app-shell-requests.js";
import { requestModelPicker } from "./utils/model-picker-request.js";
import { useMainLayout } from "./hooks/use-main-layout.js";
import { useUnownedPanelTabs } from "./preview/unowned-panel-tabs.js";
import { getWebSurfaces } from "./preview/web-surfaces.js";
import { PANEL_COMMANDS, panelCommandFor, type PanelCommandId } from "./components/panel-commands.js";
import { matchesShortcut, useShortcutSettings, useShortcutSettingsSync, withShortcutHint } from "./hooks/use-shortcuts.js";
import { AgentStatusGlyph } from "./components/AgentStatusGlyph.js";
import { PaneGutter, PANE_HOME, PaneFrame, areaStyle, chatGroupApi, useChatGroups, type PaneSplitAxis } from "./components/PaneFrame.js";
import type { DropTarget } from "./components/pane-drop.js";
import { useSidebarQueueCounts } from "./hooks/use-sidebar-queue-counts.js";
import { useSessionList, useTurnAttention, type SessionSummary } from "./hooks/use-sessions.js";
import { isInlineViewKey, isInstanceViewKey, parseInlineViewKey, type InlineViewKey, type InstanceViewKey, type PluginViewKey } from "../../shared/view-key.js";
import { COLLAPSED_RAIL_RESERVE, CONTENT_TITLE_INSET, NARROW_DEAD_BAND_PX, RAIL_BAND_LEAD, SHELL_GUTTER, sidebarPushThreshold } from "../../shared/shell-geometry.js";
import { RecentlyDeniedDialog } from "./dialogs/RecentlyDeniedDialog.js";
import { BackgroundWorkNotices } from "./components/BackgroundWorkNotices.js";
import { WelcomeDialog } from "./components/WelcomeDialog.js";
import { OnboardingEducation } from "./components/OnboardingEducation.js";
import { GettingStartedRailButton } from "./components/sidebar/GettingStartedRailButton.js";
import { DevConsoleToggle } from "./components/DevConsoleToggle.js";
import { ApprovalLaneCard, ApprovalRequestStatus, unattributedRequestLabel, useUnheldConversationName } from "./components/permissions/ApprovalDock.js";
import { OverlayCardRegion } from "./components/OverlayCardRegion.js";
import type { ApprovalRequest } from "./types.js";
import type { UserApprovalHitPayload, UserApprovalVerdict } from "../../shared/permissions-events.js";
import type { ExactDenyDraft } from "./exact-permission-decision.js";

import { getApi, getPluginViewDescription, getPluginViewLabel, toViewKey } from "./api-client.js";
import type { PluginEntry } from "./types.js";
import { pluginIconFor } from "./utils/plugin-icon.js";
import {
  parsePluginDoctorViewKey,
  parsePluginSettingsViewKey,
  toPluginDoctorViewKey,
} from "./utils/plugin-doctor-view.js";
import { buildQuickActions } from "./components/command-actions.js";
import { useAppUpdate } from "./hooks/use-app-update.js";
import { useContainerNarrow } from "./hooks/use-container-narrow.js";
import { useSidebarState } from "./hooks/use-sidebar-state.js";
import { Button } from "../../components/ui/button.js";
import { HoldWhileClosing } from "../../components/ui/dialog.js";
import { MessageSquareText, PanelLeftOpen } from "lucide-react";
import { SIDEBAR_WIDTH_PREF, usePanelWidth } from "./hooks/use-panel-width.js";
import { useActiveView } from "./hooks/use-active-view.js";
import { useSettingsTab } from "./hooks/use-settings-tab.js";
import { useProjectPreferences } from "./hooks/use-project-preferences.js";
import { useRoutineOverlay } from "./hooks/use-routine-overlay.js";
import { isSuggestionsSession, sessionDisplayTitle } from "../../shared/suggestions-session.js";
import { usePluginViewRouting } from "./hooks/use-plugin-view-routing.js";
import { useOnboardingTourController } from "./hooks/use-onboarding-tour-controller.js";
import { useGuideMilestoneEvents } from "./hooks/use-guide-milestone-events.js";
import { GuideShownMark } from "./onboarding/GuideShownMark.js";
import { GuideCue } from "./onboarding/GuideCue.js";
import { GettingStartedContext, type GettingStartedModel } from "./onboarding/getting-started-context.js";
import { ApprovalHelpContext } from "./onboarding/approval-help-context.js";
import type { GuideDestination } from "./onboarding/getting-started.js";
import { useGettingStartedShortcut } from "./hooks/use-getting-started-shortcut.js";
import { usePluginLifecycleRefresh } from "./hooks/use-plugin-lifecycle-refresh.js";
import type { NotificationToastMeta, ToastItem } from "./hooks/use-status-bar.js";
import { useWindowNotices } from "./hooks/use-window-notices.js";
import { useMarketplaceContentRecovery } from "./installed-content.js";
import { useSettingsResetNotice } from "./hooks/use-settings-reset-notice.js";
import { WorkflowProjects } from "./components/work-board/workflow-projects.js";
import { NotificationHistoryContext } from "./context/NotificationHistoryContext.js";
import { useSettings } from "./hooks/use-settings.js";
import { workBoardApprovalMatchesProject } from "./components/work-board/use-board-approvals.js";
import { ApprovalSurfaceProvider, useApproval, type ApprovalSurfaceContextValue } from "./hooks/use-approval.js";
import { usePermissionSignals } from "./hooks/use-permission-signals.js";
import { useApprovalSentence } from "./hooks/use-approval-sentence.js";
import { useSearch, type TranscriptEntriesSource } from "./hooks/use-search.js";
import { useStarred } from "./hooks/use-starred.js";
import { useMarketplaceUpdates } from "./hooks/use-marketplace-updates.js";
import { useMarketplaceAnnouncements } from "./hooks/use-marketplace-announcements.js";
import type { MarketplaceAnnouncementActionTarget } from "../../shared/marketplace-announcements.js";
import { useBootstrapStatus } from "./hooks/use-bootstrap-status.js";
import { usePluginMarketplace } from "./hooks/use-plugin-marketplace.js";
import { requestUpdateReview } from "./tabs/git-marketplace/update-review-request.js";
import { onNewChatDraft } from "./chat-draft-request.js";
import type { PackageUpdateView } from "../../shared/git-marketplace.js";
import { usePluginAuthStatuses } from "./hooks/use-plugin-auth-status.js";
import { useRolePresets } from "./hooks/use-role-presets.js";
import { useAppBootstrap } from "./hooks/use-app-bootstrap.js";
import { useWindowFileDropGuard } from "./hooks/use-window-file-drop-guard.js";
import { useAccessibilitySignalModes } from "./accessibility-signal-engine.js";
import { normalizeSettingsTab, type SettingsPath } from "../../shared/settings-tabs.js";
import {
  BUILTIN_LABEL_KEYS,
  BUILTIN_VIEW_ICONS,
  toViewLocation,
  viewLocationBreadcrumb,
  type PaneViewKey,
  type ViewLocation,
} from "./utils/view-location.js";
import { useViewHistory } from "./hooks/use-view-history.js";
import { useViewHistoryShortcuts } from "./hooks/use-view-history-shortcuts.js";
import type { ProjectIdentity, ProjectSelection } from "../../shared/project-identity.js";
import {
  defaultProjectFromProjects,
  findWorkspaceProject,
  projectIdentityFromPayload,
  projectRootEquals,
  workspaceRootsToProjects,
} from "../../shared/project-identity.js";
import { useProjectSelection } from "./hooks/use-project-selection.js";
import { useRemoveProject } from "./hooks/use-remove-project.js";
import { RemoveProjectDialog } from "./components/sidebar/RemoveProjectDialog.js";
import { formatIpcError } from "./format-ipc-error.js";
import type { ProjectErrorReporter } from "./hooks/use-add-project-folder.js";
import { TEST_IDS } from "../../shared/test-ids.js";
import { EnterScope } from "../../components/ui/motion/enter-scope.js";
import { errorMessage } from "../../shared/error-message.js";
import type { MemoryFixTarget } from "./components/MemoryFixCard.js";
import { hostPlatform, keyboardPlatform } from "./utils/host-platform.js";

/** A canvas not laid out yet measures 0x0 — that is "unmeasured", not "no room". */
/** The onboarding registry key a pane's Settings view registers under. */
function settingsPresenceKey(paneId: string): string {
  return `settings:${paneId}`;
}

function measuredCanvasSize(canvas: HTMLElement | null) {
  return canvas && canvas.clientWidth > 0 && canvas.clientHeight > 0
    ? { width: canvas.clientWidth, height: canvas.clientHeight }
    : undefined;
}

export function App() {
  const { locale, t } = useTranslation();
  const api = useMemo(() => getApi(), []);
  useShortcutSettingsSync(api);
  const shortcutSettings = useShortcutSettings();

  // Prevent dropped files from navigating the window to file://.
  useWindowFileDropGuard();
  // Accessibility signals follow the stored modes; the sources are the chat groups and the approval queue below.
  useAccessibilitySignalModes(api);

  // Read the focused tile through the session registry; see chat-group-session-registry.ts for store lifetime.
  const chatGroupSessions = useMemo(() => new ChatGroupSessionRegistry(), []);

  // The conversation list belongs to the window, independently of tile sessions.
  const { sessions, sessionsLoaded, sessionsLoadFailed, hiddenRoots, hasArchived, visibleSurfaceIds, refreshSessions, configureSessions } = useSessionList(api);
  // The cards, sidebar actions and pane captions read the same immutable window projection.
  const sessionsById = useMemo(() => new Map(sessions.map(row => [row.id, row])), [sessions]);

  // Window-scoped toasts subscribe before plugin auth can emit them.
  const {
    history: notificationHistory,
    latestPolite: statusLatestPolite,
    latestError: statusLatestError,
    pushToast: statusPushToast,
    upsertToast: statusUpsertToast,
  } = useWindowNotices(api);
  useSettingsResetNotice(api, statusPushToast);

  // Notification clicks restore and focus the window through notifyClick; other toasts carry no notification.
  const handleStatusToastClick = useCallback(
    (toast: { id: string; notification?: NotificationToastMeta }) => {
      if (!toast.notification) return;
      try {
        void api.notifyClick?.({
          kind: toast.notification.kind,
          contextRef: toast.notification.contextRef,
        });
      } catch {
        // notifyClick is best-effort UX; failure must not crash the bar.
      }
    },
    [api],
  );

  // Download and install require a badge click; unsigned macOS builds use a manual-install toast.
  const appUpdate = useAppUpdate(api, () => {
    // Unsigned macOS builds require manual installation; the host has opened the update guide.
    statusPushToast({
      severity: "warning",
      message: t("app.manualInstallRequiredToast"),
    });
  });

  const onboarding = useOnboardingTourController(api);
  const { checkApiKey, effectiveHasApiKey } = onboarding;
  const [recentlyDeniedOpen, setRecentlyDeniedOpen] = useState(false);
  // Persist the current settings tab and return view so restart resumes the same page.
  const { settingsTab, setSettingsTab, restoresApplied: settingsTabRestoresApplied } =
    useSettingsTab(api);
  const [shellElement, setShellElement] = useState<HTMLDivElement | null>(null);
  const chatGroupCanvasRef = useRef<HTMLDivElement>(null);
  const [canvasElement, setCanvasElement] = useState<HTMLDivElement | null>(null);
  const handleCanvasRef = useCallback((element: HTMLDivElement | null) => {
    chatGroupCanvasRef.current = element;
    setCanvasElement(element);
  }, []);
  // Persisted sidebar width drives both the card and the canvas reserve.
  const {
    width: sidebarWidth,
    setWidth: setSidebarWidth,
    commitWidth: commitSidebarWidth,
  } = usePanelWidth(api, SIDEBAR_WIDTH_PREF);
  const pushThreshold = sidebarPushThreshold(sidebarWidth);
  const { isNarrow: sidebarNarrow, width: shellWidth } = useContainerNarrow(shellElement, {
    enter: pushThreshold, exit: pushThreshold + NARROW_DEAD_BAND_PX,
  });
  const { sidebarState, setSidebarState, restoring: sidebarRestoring } = useSidebarState(api, shellWidth, sidebarNarrow);
  const sidebarCollapsed = sidebarState === "rail";
  const sidebarHidden = sidebarState === "hidden";
  const sidebarOverlay = sidebarNarrow && sidebarState === "expanded";
  const sidebarFocusPending = useRef(false);
  const sidebarRestoreStateRef = useRef<"expanded" | "rail">("expanded");
  useEffect(() => {
    if (!sidebarFocusPending.current) return;
    sidebarFocusPending.current = false;
    shellElement?.querySelector<HTMLButtonElement>(sidebarHidden
      ? '[data-testid="sidebar-show"]'
      : '[data-testid="sidebar-collapse-toggle"]')?.focus({ preventScroll: true });
  }, [sidebarHidden, shellElement]);
  const showSidebar = useCallback(() => {
    sidebarFocusPending.current = true;
    setSidebarState(sidebarRestoreStateRef.current);
  }, [setSidebarState]);

  // Tile geometry follows docs/design/tiled-chat-groups.md.
  const chatGroups = useChatGroups(canvasElement);
  const mainSurfaces = useMainSurfaces();
  // The project a new main surface opens in: the window's project, known once the project list has loaded (set below).
  const surfaceProjectRootRef = useRef<string | undefined>(undefined);
  /** The project for a new main surface, or undefined (after telling the user) while the project list is unavailable:
   * a surface is never created or moved without knowing which project it belongs to. */
  const surfaceProjectRoot = useCallback((): string | undefined => {
    const root = surfaceProjectRootRef.current;
    if (!root) statusPushToast({ severity: "error", message: t("app.surfaceProjectUnknown") });
    return root;
  }, [statusPushToast, t]);
  /** The project of the conversation a side panel belongs to: that is where its tab goes when it moves to the main area. Undefined
   * (after telling the user) when that project is not open or the project list is unavailable. */
  const sidePanelProjectRoot = useCallback((chatGroupId: string): string | undefined => {
    const projects = workspaceProjectsRef.current;
    const ownerRoot = chatGroupSessions.read(chatGroupId)?.currentSessionProject.projectRoot;
    const root = ownerRoot ? findWorkspaceProject(projects, ownerRoot)?.projectRoot : defaultProjectFromProjects(projects)?.projectRoot;
    if (!root) {
      statusPushToast({
        severity: "error",
        message: t(projects.length === 0 ? "app.surfaceProjectUnknown" : "app.surfaceProjectNotOpen"),
      });
    }
    return root;
  }, [chatGroupSessions, statusPushToast, t]);
  const [paneChatOpenTabIds, setPaneChatOpenTabIds] = useState<ReadonlySet<string>>(() => new Set());
  const setPaneChatOpen = useCallback((tabId: string, open: boolean) => {
    setPaneChatOpenTabIds((current) => {
      if (current.has(tabId) === open) return current;
      const next = new Set(current);
      if (open) next.add(tabId);
      else next.delete(tabId);
      return next;
    });
  }, []);
  // Pane layout, terminal directories and page addresses persist across launches.
  const { hydrated: workspaceHydrated } = useMainLayout(api, chatGroups, mainSurfaces);
  // Watch every terminal for attention notifications, including hidden terminals.
  const terminalNotificationTitle = useCallback(() => t("mainPanels.terminalNotificationTitle"), [t]);
  const osNotificationsAllowed = useCallback(async () => (await api.getSettings()).alerts?.osNotificationsEnabled !== false, [api]);
  useTerminalAttentionWatcher(api.terminal, terminalNotificationTitle, osNotificationsAllowed);

  /** Window controls address the focused tile, including search, streaming status and tour prefills. */
  // Split along the longer pixel dimension; tree fractions alone cannot identify it.
  const focusedSession = useChatGroupSessionMetadata(chatGroupSessions, chatGroups.focusedId);
  const tileSessions = useTileSessions(chatGroupSessions);
  const { streaming, currentSessionId, currentSessionProject } = focusedSession;
  const settings = useSettings(api);
  const focusedEntriesSource = useMemo<TranscriptEntriesSource>(
    () => ({
      subscribe: (listener) => chatGroupSessions.subscribe(chatGroups.focusedId, listener),
      read: () => chatGroupSessions.readEntries(chatGroups.focusedId),
    }),
    [chatGroupSessions, chatGroups.focusedId],
  );

  const {
    open: searchOpen, query: searchQuery, caseSensitive: searchCase,
    extended: searchExtended, toggleExtended: toggleSearchExtended, progress: searchProgress,
    entries: searchEntries,
    matches: searchMatches, matchSet: searchMatchSet, excerpts: searchExcerpts, matchIdx: searchIdx, highlight: searchHighlight,
    changeQuery: searchChangeQuery, toggleCase: searchToggleCase,
    openOverlay: searchOpenOverlay, toggleOverlay: searchToggleOverlay, closeOverlay: searchCloseOverlay,
    nextMatch: searchNext, prevMatch: searchPrev, jumpToMatch: searchJumpToMatch,
  } = useSearch(focusedEntriesSource, {
    processingDisplayLevel: settings.processingDisplayLevel,
    streaming,
  });

  const handleExport = useCallback(async (format: "markdown" | "json", sessionId?: string) => {
    try { await api.chatExport(format, sessionId); }
    catch (err) { console.warn("[ave] export failed:", errorMessage(err)); }
  }, [api]);

  // Import creates a new session and returns its id; it never overwrites the current session.
  const handleImport = useCallback(async (): Promise<string | null> => {
    try {
      const result = await api.chatImport();
      return result.ok ? result.sessionId : null;
    } catch (err) {
      console.warn("[ave] import failed:", errorMessage(err));
      return null;
    }
  }, [api]);

  // Focus an existing tile instead of loading its session twice. Refs keep shared callbacks stable during streaming.
  const chatGroupsRef = useRef(chatGroups);
  chatGroupsRef.current = chatGroups;
  const { focus: focusGroup } = chatGroups;
  const focusChatGroup = useCallback((chatGroupId: string): boolean => {
    const { tree, focusedId } = chatGroupsRef.current;
    // A host focus request can race a tile close; never focus an id absent from the tree.
    if (chatGroupId === focusedId || !leafIds(tree).includes(chatGroupId)) return false;
    focusGroup(chatGroupId);
    return true;
  }, [focusGroup]);
  // Card placement needs all tile sessions plus the focused pane for cards with no conversation owner.
  const overlayCardTileForWindow = useCallback(
    (card: { originSessionId?: string }): OverlayCardPlacement =>
      overlayCardTile(tileSessions, chatGroups.focusedId, card),
    [tileSessions, chatGroups.focusedId],
  );

  // Fire-and-forget: a removed group is no longer addressable by the window.
  const releaseChatGroupLoop = useCallback((chatGroupId: string) => {
    const groupApi = chatGroupApi(api, chatGroupId);
    releaseRailChat(groupApi);
    void groupApi.chatGroupRelease().catch((err: unknown) => {
      console.warn("[ave] chat group release failed: %s", errorMessage(err));
    });
  }, [api]);

  // Release conversations on tile close or idle-group adoption, never when the canvas folds.
  const closeChatGroup = useCallback((chatGroupId: string) => {
    if (newChatRequestRef.current?.sourceId === chatGroupId) newChatRequestRef.current.cancel();
    chatGroups.close(chatGroupId);
    releaseChatGroupLoop(chatGroupId);
  }, [chatGroups, releaseChatGroupLoop]);

  const [pendingSessionDrop, setPendingSessionDrop] =
    useState<{ chatGroupId: string; sessionId: string } | null>(null);
  // Text offered to a reopened conversation's composer (the home's latest-chat start), once a tile holds that conversation: the
  // tile restores the conversation's own parked draft as it switches, and an offer never replaces a draft the user left.
  // Dropped once the tiles change without that conversation (settleComposerOffer), so it never reaches a later visit.
  const [pendingComposerText, setPendingComposerText] = useState<PendingComposerOffer | null>(null);
  // New Chat with an opening draft beside a busy tile: started in the adopted tile once it publishes its handle.
  /** Tiles whose conversation came from another computer or went there; each move mounts the tile anew. */
  const [movedTiles, setMovedTiles] = useState<ReadonlyMap<string, { count: number; taken?: HeldConversation }>>(() => new Map());
  useEffect(() => api.onChatGroupMoved?.(({ chatGroupId, sessionId, movedTo }) => {
    setConversationTaken(sessionId, movedTo !== undefined);
    setMovedTiles((tiles) => new Map(tiles).set(chatGroupId, {
      count: (tiles.get(chatGroupId)?.count ?? 0) + 1, ...(movedTo && { taken: { sessionId, computer: movedTo.computer } }),
    }));
  }), [api]);
  const [createdChats, setCreatedChats] = useState<ReadonlyMap<string, CreatedChat>>(() => new Map());
  const liveGroupIds = useMemo(
    () => new Set(chatGroups.groups.map((group) => group.id)),
    [chatGroups.groups],
  );
  useEffect(() => {
    setCreatedChats((current) => pruneGroupRequests(current, liveGroupIds, tileSessions));
  }, [liveGroupIds, tileSessions]);
  const [newChatNotice, setNewChatNotice] = useState<{
    groupId: string;
    toast: ToastItem;
    capacity?: { groupCount: number; busyGroupIds: readonly string[] };
  } | null>(null);
  const [newChatFocus, setNewChatFocus] = useState<{
    groupId: string;
    sessionId: string;
    canFocus: () => boolean;
    onFocused: () => void;
    onUnavailable: () => void;
  } | null>(null);
  const dismissNewChatNotice = useCallback((toast: ToastItem) => {
    setNewChatNotice((current) => current?.toast === toast ? null : current);
  }, []);
  type NewChatRequest = {
    sourceId: string;
    ownsPane: () => boolean;
    allowLauncherFocus: () => void;
    cancel: () => void;
  };
  const newChatRequestRef = useRef<NewChatRequest | null>(null);
  const canLaunchNewChat = useCallback(() => {
    const pending = newChatRequestRef.current;
    if (!pending) return true;
    pending.allowLauncherFocus();
    return false;
  }, []);
  const [newChatDeparture, setNewChatDeparture] = useState<NewChatRequest | null>(null);
  const isNewChatDepartureLocked = useCallback((id: string) => newChatRequestRef.current?.sourceId === id, []);
  useLayoutEffect(() => {
    const request = newChatRequestRef.current;
    if (request && !request.ownsPane()) request.cancel();
  });

  const focusTileHolding = useCallback((sessionId: string): boolean => {
    const holder = tileHoldingSession(tileSessions, sessionId);
    if (holder === undefined) return false;
    // A session in the focused tile is already reached even when focusChatGroup reports no focus change.
    focusChatGroup(holder.chatGroupId);
    return true;
  }, [tileSessions, focusChatGroup]);

  /** Adopt beside a busy group, or return null at the busy-group ceiling. Deliver the session after the new tile publishes
   * its handle. */
  const adoptGroupBeside = useCallback((
    targetGroupId: string,
    reveal: "beside" | "alone" = "beside",
  ): string | null => {
    const adopted = chatGroupsRef.current.adopt(targetGroupId, (chatGroupId) => {
      const each = chatGroupSessions.read(chatGroupId);
      // Until a tile holds a verified session, it cannot safely be set aside.
      if (!each?.currentSessionId) return false;
      return !each.streaming && !sessions.some((row) => row.id === each.currentSessionId && row.running);
    }, measuredCanvasSize(chatGroupCanvasRef.current), reveal);
    if (!adopted) {
      statusPushToast({
        severity: "warning",
        message: t("app.conversationCeilingReached", { count: MAX_CHAT_GROUPS }),
      });
      return null;
    }
    if (adopted.released !== null) {
      releaseChatGroupLoop(adopted.released);
      // Disclose replacement of a tile: the session persists, but its draft and scroll position do not.
      statusPushToast({
        severity: "info",
        message: t("app.conversationSetAside"),
      });
    }
    return adopted.chatGroupId;
  }, [chatGroupSessions, releaseChatGroupLoop, sessions, statusPushToast, t]);

  /** Never swap sessions on a running loop: saveSession would write one conversation into the other session file. */
  const reachSession = useCallback(async (
    sessionId: string,
    targetGroupId: string,
    reveal: "beside" | "alone" = "beside",
  ): Promise<boolean> => {
    newChatRequestRef.current?.cancel();
    if (focusTileHolding(sessionId)) return true;
    const target = tileSessions.find((tile) => tile.chatGroupId === targetGroupId);
    const tile = chatGroupSessions.read(targetGroupId);
    if (target !== undefined && !target.streaming && tile) return tile.loadSession(sessionId);
    const adoptedGroupId = adoptGroupBeside(targetGroupId, reveal);
    if (adoptedGroupId === null) return false;
    // Deliver the adopted session when its tile publishes a handle.
    setPendingSessionDrop({ chatGroupId: adoptedGroupId, sessionId });
    return true;
  }, [adoptGroupBeside, chatGroupSessions, focusTileHolding, tileSessions]);

  const reachSessionRef = useRef(reachSession);
  reachSessionRef.current = reachSession;

  const handleLoadSessionAndRefresh = useCallback(
    // Picking a conversation never asks for a split; only a drop onto the canvas does.
    (sessionId: string) => reachSession(sessionId, chatGroupsRef.current.focusedId, "alone"),
    [reachSession],
  );

  const handleImportAndLoad = useCallback(async () => {
    const sessionId = await handleImport();
    if (!sessionId) return;
    await handleLoadSessionAndRefresh(sessionId);
  }, [handleImport, handleLoadSessionAndRefresh]);

  /** Edge drops create a tile; defer loading until that tile publishes its handle. */
  const handleSessionDrop = useCallback((
    targetGroupId: string,
    sessionId: string,
    target: DropTarget,
  ): boolean => {
    const holder = tileHoldingSession(tileSessions, sessionId);
    if (holder) {
      chatGroups.focus(holder.chatGroupId);
      return true;
    }
    if (target === "center") {
      chatGroups.focus(targetGroupId);
      // Use reachSession for center drops so a busy tile can adopt a group instead of silently refusing the load.
      void reachSession(sessionId, targetGroupId);
      return true;
    }
    const created = chatGroups.dropOnEdge(targetGroupId, target);
    // The frame disables edge drops at the four-tile ceiling; a caller without that frame says so itself.
    if (!created) return false;
    setPendingSessionDrop({ chatGroupId: created, sessionId });
    return true;
  }, [chatGroups, reachSession, tileSessions]);

  useEffect(() => {
    if (!pendingSessionDrop) return;
    const { chatGroupId, sessionId } = pendingSessionDrop;
    const deliver = () => {
      const tile = chatGroupSessions.read(chatGroupId);
      if (!tile) return false;
      void tile.loadSession(sessionId);
      setPendingSessionDrop(null);
      return true;
    };
    if (deliver()) return;
    return chatGroupSessions.subscribe(chatGroupId, () => { deliver(); });
  }, [pendingSessionDrop, chatGroupSessions]);

  const tileSessionsRef = useRef(tileSessions);
  tileSessionsRef.current = tileSessions;
  useEffect(() => {
    if (!pendingComposerText) return;
    const settled = settleComposerOffer(pendingComposerText, tileSessions);
    if (settled.kind === "wait") return;
    if (settled.kind === "offer") {
      const tile = chatGroupSessions.read(settled.chatGroupId);
      if (!tile) return;
      tile.offerComposerText(pendingComposerText.text);
    }
    setPendingComposerText(null);
  }, [pendingComposerText, tileSessions, chatGroupSessions]);

  /** Move surface ownership and pane location together; the surface itself stays mounted. */
  const surfaceMoves = useMemo<SurfaceMoves>(() => {
    const sinkOf = (chatGroupId: string) => {
      const sink = getSideTabsSink(chatGroupId);
      // Every pane must have a mounted conversation group and side panel.
      if (!sink) throw new Error(`side-tabs-sink-missing:${chatGroupId}`);
      return sink;
    };
    const guestUrl = (tabId: string) => getWebSurfaces().find((each) => each.tabId === tabId)?.url ?? null;
    const tabToSide: SurfaceMoves["tabToSide"] = (tabId, toGroupId) => {
      const sink = sinkOf(toGroupId);
      if (sink.activate(tabId)) {
        chatGroups.focus(toGroupId);
        return;
      }
      const held = mainSurfaces.get(tabId);
      // Only terminal and web surfaces have side-panel tabs; a caller moving a folder view is a defect.
      if (held && !isToolMainSurface(held)) throw new Error(`surface-not-movable:${held.kind}`);
      const surface = held ? mainSurfaces.release(tabId) : undefined;
      let adopted = false;
      if (surface && isToolMainSurface(surface)) {
        sink.adopt({ id: surface.tabId, kind: surface.kind, ordinal: surface.ordinal }, surface.kind === "browser" ? guestUrl(tabId) : null);
        adopted = true;
        for (const [paneId, content] of Object.entries(chatGroups.contentById)) {
          if (content?.surface === tabId) chatGroups.setPaneContent(paneId, PANE_HOME);
        }
      } else {
        for (const group of chatGroups.groups) {
          if (group.id === toGroupId) continue;
          const source = sinkOf(group.id);
          if (!source.snapshot().some((tab) => tab.tabId === tabId)) continue;
          const tab = source.release(tabId);
          if (!tab) return;
          sink.adopt(tab, tab.kind === "browser" ? guestUrl(tabId) : null);
          adopted = true;
          break;
        }
      }
      if (!adopted) return;
      sink.open();
      chatGroups.focus(toGroupId);
    };
    return {
      tabToSide,
      tabToMain: (fromGroupId, tabId, drop) => {
        const sink = sinkOf(fromGroupId);
        // Everything that can refuse the move is settled before the side panel lets go of the tab.
        const held = sink.snapshot().find((each) => each.tabId === tabId);
        if (!held) return;
        if (!isMovableTabKind(held.kind)) throw new Error(`surface-not-movable:${held.kind}`);
        // A side tab belongs to its pane's conversation, so in the main area it belongs to that conversation's project (the
        // 기본 프로젝트 for one without a root).
        const projectRoot = sidePanelProjectRoot(fromGroupId);
        if (!projectRoot) return;
        const tab = sink.release(tabId);
        if (!tab) return;
        mainSurfaces.adopt({ tabId, kind: held.kind, ordinal: tab.ordinal, url: held.kind === "browser" ? guestUrl(tabId) : null, projectRoot });
        const location: ViewLocation = { view: VIEW_OF_SURFACE_KIND[held.kind], surface: tabId };
        if (drop) {
          const placed = drop.target === "center" ? null : chatGroups.placeOnEdge(drop.paneId, drop.target, location);
          if (placed === null) {
            chatGroups.setPaneContent(drop.paneId, location);
            chatGroups.focus(drop.paneId);
          }
          return;
        }
        const beside = chatGroups.canSplit
          && chatGroups.splitFits(fromGroupId, "row", measuredCanvasSize(chatGroupCanvasRef.current))
          ? chatGroups.placeOnEdge(fromGroupId, "right", location)
          : null;
        if (beside === null) chatGroups.setPaneContent(fromGroupId, location);
      },
      paneToSide: (paneId, toGroupId = paneId) => {
        const surfaceId = chatGroups.contentById[paneId]?.surface;
        if (!surfaceId) return;
        // A folder view has no side-panel form; the command does nothing for it.
        const held = mainSurfaces.get(surfaceId);
        if (held && !isToolMainSurface(held)) return;
        tabToSide(surfaceId, toGroupId);
      },
    };
  }, [chatGroups, mainSurfaces, sidePanelProjectRoot]);

  const handleSurfaceDrop = useCallback((targetPaneId: string, payload: SurfaceDragPayload, target: DropTarget) => {
    if ("side" in payload.from) {
      surfaceMoves.tabToMain(payload.from.side, payload.tabId, { paneId: targetPaneId, target });
      return;
    }
    const fromPane = payload.from.pane;
    if (fromPane === targetPaneId) return;
    const location = chatGroups.contentById[fromPane];
    if (!location?.surface) return;
    const placed = target === "center" ? null : chatGroups.placeOnEdge(targetPaneId, target, location, fromPane);
    if (placed === null) chatGroups.movePaneContent(fromPane, targetPaneId);
  }, [chatGroups, surfaceMoves]);

  /** Move a terminal or page to another project from its row menu (case 20). The menu is native and answers later, so the
   * project may have been removed meanwhile; a surface never lands in a project that is not open. */
  const moveSurfaceToProject = useCallback((tabId: string, projectRoot: string) => {
    if (!findWorkspaceProject(workspaceProjectsRef.current, projectRoot)) {
      statusPushToast({ severity: "error", message: t("app.surfaceMoveProjectGone") });
      throw new Error(`project-unknown: ${projectRoot} is not an open project`);
    }
    mainSurfaces.setProjectRoot(tabId, projectRoot);
  }, [mainSurfaces, statusPushToast, t]);

  const reopenClosedSurface = useCallback(() => {
    const closed = mainSurfaces.takeLastClosed();
    if (!closed) return;
    // A surface never lands in a project that is not open: the closed one's project may have been removed since.
    if (!findWorkspaceProject(workspaceProjectsRef.current, closed.projectRoot)) {
      statusPushToast({ severity: "error", message: t("app.surfaceProjectUnknown") });
      return;
    }
    // Restore terminals at their last directory and pages at their last address.
    const surface = mainSurfaces.create(closed.kind, { url: closed.url, cwd: closed.cwd, projectRoot: closed.projectRoot });
    chatGroups.setPaneContent(chatGroups.focusedId, { view: VIEW_OF_SURFACE_KIND[closed.kind], surface: surface.tabId });
  }, [chatGroups, mainSurfaces, statusPushToast, t]);

  const activeSurfaceOf = useCallback((surface: Pick<ToolMainSurface, "kind" | "tabId" | "ordinal" | "cwd">): ActiveSurface => ({
    kind: surface.kind,
    tabId: surface.tabId,
    label: `${t(BUILTIN_LABEL_KEYS[VIEW_OF_SURFACE_KIND[surface.kind]])} ${surface.ordinal}`,
    cwd: surface.cwd ?? null,
  }), [t]);
  const mainBrowserHostRef = useRef({ chatGroups, mainSurfaces });
  mainBrowserHostRef.current = { chatGroups, mainSurfaces };
  const openWorkspaceSurface = useCallback((tabId: string) => {
    const { chatGroups: groups, mainSurfaces: surfaces } = mainBrowserHostRef.current;
    const surface = surfaces.get(tabId);
    if (surface) {
      const paneId = Object.entries(groups.contentById).find(([, content]) => content?.surface === tabId)?.[0];
      if (paneId) {
        groups.focus(paneId);
      } else groups.setPaneContent(groups.focusedId, { view: VIEW_OF_SURFACE_KIND[surface.kind], surface: tabId });
      if (isToolMainSurface(surface)) showActiveSurface(activeSurfaceOf(surface));
      return true;
    }
    const groupId = activateSideTab(tabId);
    // A tab in a conversation's parked panel: show that conversation, which brings its panel back on this tab.
    const parkedOwner = groupId ? undefined : parkedPanelOwner(tabId);
    if (parkedOwner !== undefined) {
      selectParkedTab(tabId, true);
      void reachSessionRef.current(parkedOwner, groups.focusedId, "alone");
      return true;
    }
    if (groupId) {
      groups.setPaneContent(groupId, PANE_HOME);
      groups.focus(groupId);
      const selected = getSideTabsSink(groupId)?.snapshot().find((entry) => entry.tabId === tabId);
      if (!selected) throw new Error("Selected surface is missing");
      showActiveSurface(activeSurfaceOf(selected));
      return true;
    }
    return false;
  }, [activeSurfaceOf]);

  const focusObservedBrowser = useCallback((tabId: string) => {
    openWorkspaceSurface(tabId);
  }, [openWorkspaceSurface]);

  /** 옆에 분할로 열기 (case 20) for a conversation: a new tile beside the focused one, or the tile already holding it. */
  const openSessionBeside = useCallback((sessionId: string) => {
    if (handleSessionDrop(chatGroupsRef.current.focusedId, sessionId, "right")) return;
    statusPushToast({ severity: "warning", message: t("app.newPaneNoRoom") });
  }, [handleSessionDrop, statusPushToast, t]);

  /** Close a terminal or page in the main area wherever it is asked from — its pane's close button or its sidebar row. */
  const closeMainSurface = useCallback((tabId: string) => {
    const { chatGroups: groups, mainSurfaces: surfaces } = mainBrowserHostRef.current;
    const surface = surfaces.get(tabId);
    if (!surface) throw new Error(`surface-unknown: ${tabId} is not in the main area`);
    for (const [paneId, content] of Object.entries(groups.contentById)) {
      if (content?.surface === tabId) groups.setPaneContent(paneId, PANE_HOME);
    }
    surfaces.close(tabId);
    forgetActiveSurface(tabId);
    if (surface.kind === "terminal") {
      void api.terminal?.kill(tabId);
      disposeLiveTerminal(tabId);
    }
  }, [api]);

  /** 옆에 분할로 열기 (case 20) for a terminal or page: a new pane beside the focused one, or its own pane if it has one. */
  const openSurfaceBeside = useCallback((tabId: string) => {
    const { chatGroups: groups, mainSurfaces: surfaces } = mainBrowserHostRef.current;
    const surface = surfaces.get(tabId);
    if (!surface) throw new Error(`surface-unknown: ${tabId} is not in the main area`);
    const shownIn = Object.entries(groups.contentById).find(([, content]) => content?.surface === tabId)?.[0];
    if (shownIn) {
      groups.focus(shownIn);
      return;
    }
    if (groups.placeOnEdge(groups.focusedId, "right", { view: VIEW_OF_SURFACE_KIND[surface.kind], surface: tabId }) === null) {
      statusPushToast({ severity: "warning", message: t("app.newPaneNoRoom") });
      return;
    }
    if (isToolMainSurface(surface)) showActiveSurface(activeSurfaceOf(surface));
  }, [activeSurfaceOf, statusPushToast, t]);

  /** Reveal the tab's owning pane and its conversation, wherever presentation last placed it. */
  const openPaneChat = useCallback((tabId: string) => {
    const { chatGroups: groups, mainSurfaces: surfaces } = mainBrowserHostRef.current;
    if (surfaces.get(tabId)) {
      if (openWorkspaceSurface(tabId)) setPaneChatOpen(tabId, true);
      else statusPushToast({ severity: "error", message: t("app.paneChatOpenFailed") });
      return;
    }
    const source = groups.groups.find((group) => getSideTabsSink(group.id)?.snapshot().some((tab) => tab.tabId === tabId));
    if (!source) {
      statusPushToast({ severity: "error", message: t("app.paneChatUnavailable") });
      return;
    }
    surfaceMoves.tabToMain(source.id, tabId, { paneId: groups.focusedId, target: "center" });
    setPaneChatOpen(tabId, true);
  }, [openWorkspaceSurface, setPaneChatOpen, surfaceMoves, statusPushToast, t]);
  const paneChatNavigation = useMemo<PaneChatNavigation>(() => ({
    openPaneChat,
    resolvePane: (tabId) => {
      const { chatGroups: groups, mainSurfaces: surfaces } = mainBrowserHostRef.current;
      const surface = surfaces.get(tabId) ?? groups.groups.flatMap((group) => getSideTabsSink(group.id)?.snapshot() ?? []).find((tab) => tab.tabId === tabId);
      return surface ? { tabId, name: `${t(BUILTIN_LABEL_KEYS[VIEW_OF_SURFACE_KIND[surface.kind]])} ${surface.ordinal}` } : undefined;
    },
  }), [openPaneChat, t]);
  const [paneChatLayoutRevision, setPaneChatLayoutRevision] = useState(0);
  useEffect(() => {
    const bump = () => setPaneChatLayoutRevision((revision) => revision + 1);
    const offLayout = subscribeMainLayoutChange(bump);
    const offPanels = subscribeParkedPanels(bump);
    return () => { offLayout(); offPanels(); };
  }, []);
  useEffect(() => {
    if (!api.sideChat) return;
    const sideChat = api.sideChat;
    const { chatGroups: groups, mainSurfaces: surfaces } = mainBrowserHostRef.current;
    const liveTabIds = new Set([
      ...surfaces.surfaces.map((surface) => surface.tabId),
      ...groups.groups.flatMap((group) => getSideTabsSink(group.id)?.snapshot().map((tab) => tab.tabId) ?? []),
      // A parked panel's tabs are still open: their conversation is just not on screen.
      ...[...parkedPanels().values()].flatMap((panel) => panel.tabs.map((tab) => tab.tabId)),
    ]);
    prunePaneChats(sideChat, liveTabIds);
    setPaneChatOpenTabIds((current) => {
      const next = new Set([...current].filter((tabId) => liveTabIds.has(tabId)));
      return next.size === current.size ? current : next;
    });
  }, [api.sideChat, mainSurfaces.surfaces, chatGroups.groups, paneChatLayoutRevision]);

  /** Show the most recent live terminal asking for attention; discard stale entries until one can be shown. */
  const jumpToUnreadTerminal = useCallback(() => {
    for (let latest = latestUnreadTerminal(); latest; latest = latestUnreadTerminal()) {
      const { tabId } = latest;
      const opened = openWorkspaceSurface(tabId);
      markTerminalRead(tabId);
      if (opened) return;
    }
  }, [openWorkspaceSurface]);

  // The reported side-chat target is also the default for agent tools that name no tab.
  useReportActiveSurface(api);
  // Closing a surface stops and archives its pane chat.
  useEffect(() => subscribeSurfaceClosed((tabId) => {
    const sideChat = api.sideChat;
    if (!sideChat) return;
    void sideChat.endPaneChat(tabId, "closed").then((res) => {
      if (!res.ok) console.warn(`pane chat for ${tabId} not ended: ${res.error}`);
      else if (res.sessionId !== null) void refreshSessions();
    }, (err: unknown) => console.warn(`pane chat for ${tabId} not ended: ${errorMessage(err)}`));
  }), [api, refreshSessions]);

  // Main-area browser selection reveals an existing page; new agent tabs belong beside the requesting chat.
  useEffect(() => connectBrowserObservations(window.ave.preview), []);
  useEffect(() => registerBrowserTabHost(api, {
    sessionId: () => null,
    hasTab: (tabId) => mainBrowserHostRef.current.mainSurfaces.get(tabId)?.kind === "browser",
    // A pane chat's own blank page takes the agent's page in place of a new tab.
    loadAgentTab: (tabId, url, requestId) => mainBrowserHostRef.current.mainSurfaces.loadAgent(tabId, url, requestId),
    selectTab: openWorkspaceSurface,
    // The main area holds no chat of its own, so an agent's show never changes it: focusing a pane or putting the page in
    // the focused pane would move the user's view. The user's own 페이지 보기 opens it.
    showTab: (tabId, forSessionId) => { if (forSessionId === null) openWorkspaceSurface(tabId); },
    closeTab: (tabId) => {
      const { chatGroups: groups, mainSurfaces: surfaces } = mainBrowserHostRef.current;
      for (const [paneId, content] of Object.entries(groups.contentById)) {
        if (content?.surface === tabId) groups.setPaneContent(paneId, PANE_HOME);
      }
      surfaces.close(tabId);
      forgetActiveSurface(tabId);
    },
  }), [api, openWorkspaceSurface]);

  // Pane focus selects the side-chat target; later shell directory reports only update that target.
  const focusedSurfaceId = chatGroups.contentById[chatGroups.focusedId]?.surface;
  const focusedMainSurface = focusedSurfaceId ? mainSurfaces.surfaces.find((each) => each.tabId === focusedSurfaceId) : undefined;
  // A folder view is no agent tool surface; focusing it leaves the last tool surface as the side chat's target.
  const focusedActiveSurface: ActiveSurface | null = focusedMainSurface && isToolMainSurface(focusedMainSurface)
    ? activeSurfaceOf(focusedMainSurface)
    : null;
  const focusedActiveSurfaceRef = useRef(focusedActiveSurface);
  focusedActiveSurfaceRef.current = focusedActiveSurface;
  useEffect(() => {
    if (focusedActiveSurfaceRef.current) showActiveSurface(focusedActiveSurfaceRef.current);
  }, [chatGroups.focusedId, focusedActiveSurface?.tabId]);
  useEffect(() => {
    if (focusedActiveSurfaceRef.current) updateActiveSurface(focusedActiveSurfaceRef.current);
  }, [focusedActiveSurface?.label, focusedActiveSurface?.cwd]);

  // The project home opens through the focused pane's view selection, which is set up further down.
  const openProjectHomeRef = useRef<() => void>(() => undefined);
  const runPanelCommand = useCallback((id: PanelCommandId) => {
    const focused = chatGroups.focusedId;
    switch (id) {
      case "project.openHome":
        openProjectHomeRef.current();
        return;
      case "sidebar.toggleVisibility":
        sidebarFocusPending.current = true;
        if (sidebarHidden) {
          showSidebar();
        } else {
          sidebarRestoreStateRef.current = sidebarState;
          setSidebarState("hidden");
        }
        return;
      case "pane.moveLeft":
      case "pane.moveRight":
      case "pane.moveUp":
      case "pane.moveDown": {
        if (!chatGroups.contentById[focused]?.surface) return;
        const direction = ({ "pane.moveLeft": "left", "pane.moveRight": "right", "pane.moveUp": "up", "pane.moveDown": "down" } as const)[id];
        const neighbor = chatGroups.paneNeighbor(focused, direction);
        if (neighbor) chatGroups.movePaneContent(focused, neighbor);
        return;
      }
      case "pane.toggleMaximize":
        if (chatGroups.canMaximize) chatGroups.toggleMaximize(focused);
        return;
      case "surface.reopenClosed":
        reopenClosedSurface();
        return;
      case "terminal.jumpToUnread":
        jumpToUnreadTerminal();
        return;
    }
  }, [chatGroups, reopenClosedSurface, jumpToUnreadTerminal, sidebarHidden, sidebarState, showSidebar, setSidebarState]);

  // Capture panel chords before terminal textareas can swallow them.
  const runPanelCommandRef = useRef(runPanelCommand);
  runPanelCommandRef.current = runPanelCommand;
  useEffect(() => {
    const darwin = keyboardPlatform() === "darwin";
    const onKeyDown = (event: KeyboardEvent) => {
      const id = panelCommandFor(event, darwin);
      if (!id) return;
      event.preventDefault();
      event.stopPropagation();
      runPanelCommandRef.current(id);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const {
    isProjectPinned,
    toggleProjectPin,
    isProjectArchived,
    toggleProjectArchived,
    projectLabel,
    setProjectLabel,
  } = useProjectPreferences(api);
  /** The name every project surface shows: the user's label, else 기본 프로젝트 for the default, else the folder name. */
  const projectDisplayName = useCallback((project: ProjectIdentity) =>
    projectLabel(project.projectRoot) ?? (project.isDefault ? t("sidebar.defaultProject") : project.projectName),
  [projectLabel, t]);
  const [slashPickerOpen, setSlashPickerOpen] = useState(false);
  const [devToolsOpen, setDevToolsOpen] = useState(false);
  const [devLabelsOn, setDevLabelsOn] = useState(false);
  const [workspaceProjects, setWorkspaceProjects] = useState<ProjectIdentity[]>([]);
  const workspaceProjectsRef = useRef(workspaceProjects);
  workspaceProjectsRef.current = workspaceProjects;
  // The window's project is the user's selection (plan D1), not the focused conversation's.
  const projectSelection = useProjectSelection(api, workspaceProjects);
  const activeProject = projectSelection.selectedProject;
  const workBoardProjectRoot = projectSelection.selection?.kind === "root" ? projectSelection.selection.root : undefined;
  const projectSelectionRef = useRef(projectSelection);
  projectSelectionRef.current = projectSelection;
  /** Opening something that belongs to another project switches to it, except in the all-projects view. */
  const followProject = useCallback((projectRoot: string | undefined) => {
    const current = projectSelectionRef.current;
    if (!projectRoot || current.selection?.kind !== "root" || projectRootEquals(current.selection.root, projectRoot)) return;
    // A project that is no longer open (removed meanwhile) is not followed.
    if (!findWorkspaceProject(workspaceProjectsRef.current, projectRoot)) return;
    current.selectRoot(projectRoot);
  }, []);

  // Bind dev-tool shortcuts only in dev mode; packaged builds expose no dev IPC handlers.
  useEffect(() => {
    if ((window as unknown as { __aveDevMode?: boolean }).__aveDevMode !== true) {
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (matchesShortcut("app.devTools", e)) {
        e.preventDefault();
        setDevToolsOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const { updates: marketplaceUpdates, skip: skipMarketplaceUpdates } = useMarketplaceUpdates(api);
  const { announcements: marketplaceAnnouncements, dismiss: dismissMarketplaceAnnouncement } = useMarketplaceAnnouncements(api);
  const { status: bootstrapStatus, dismiss: dismissBootstrapStatus, retry: retryBootstrap } = useBootstrapStatus(api);
  const notifyOutputResolution = useCallback((requestId: string, by: "tailnet-surface" | "expired") => {
    statusUpsertToast(`output-approval:${requestId}`, {
      severity: "info",
      message: by === "expired" ? t("tailnetWorkReviews.outputApprovalExpired")
        : t("tailnetWorkReviews.outputResolvedBy", { surface: t("tailnetWorkReviews.phoneSurface") }),
    });
  }, [statusUpsertToast, t]);
  const approvals = useApproval(notifyOutputResolution);
  const { queue: approvalQueue, decide: handleApprovalDecide, claims: approvalClaims } = approvals;
  // Conversation cards stay with their owning surface; unowned host/plugin cards use the focused pane. One selector drives
  // both cards and attention dots.
  const [overlayQueue, setOverlayQueue] = useState<readonly OverlayItem[]>([]);
  // The pane-chat claim identifies card ownership for chats outside the tile registry.
  const approvalClaimsVersion = useSyncExternalStore(approvalClaims.subscribe, approvalClaims.readVersion, approvalClaims.readVersion);
  const pendingAnswers = useMemo(() => selectPendingAnswers({
    approvals: approvalQueue.filter(request => {
      const route = request.workBoardProjectApproval;
      return !route || (!route.parked && workBoardApprovalMatchesProject(route, workBoardProjectRoot, activeProject?.isDefault === true));
    }),
    tiles: tileSessions,
    overlayCards: overlayQueue,
    sessionsById,
    isClaimed: (sessionId) => approvalClaims.ownerOf(sessionId) !== null,
  }), [approvalQueue, tileSessions, overlayQueue, sessionsById, approvalClaims, approvalClaimsVersion, workBoardProjectRoot, activeProject?.isDefault]);
  const pendingAnswerSessionIds = useMemo(() => {
    const ids = new Set(pendingAnswers.sessionIds);
    for (const row of sessions) if (row.attention) ids.add(row.id);
    return ids;
  }, [pendingAnswers.sessionIds, sessions]);
  const openSessionIds = useMemo(() => new Set(tileSessions.filter(tile => !tile.paneHidden).map(tile => tile.sessionId)), [tileSessions]);
  const sidebarAnswerPending = [...pendingAnswers.sessionIds].some((sessionId) => {
    const tile = tileSessions.find((candidate) => candidate.sessionId === sessionId || candidate.sideChat?.sessionId === sessionId);
    return tile === undefined || tile.paneHidden || (tile.sideChat?.sessionId === sessionId && !tile.sideChat.shown);
  });
  const workingSessions = useMemo(() => new Set([...selectWorkingSessionIds(tileSessions, sessions), ...sessions.filter((row) => row.running).map((row) => row.id)]), [tileSessions, sessions]);
  const laneApprovalHead = pendingAnswers.unattributed[0] ?? null;
  const laneConversationName = useUnheldConversationName(api, laneApprovalHead,
    laneApprovalHead?.sessionId === undefined ? undefined : sessionsById.get(laneApprovalHead.sessionId), t, locale);
  const queueCounts = useSidebarQueueCounts(api, liveGroupIds);
  const suggestionsPendingCount = useMemo(
    () => overlayQueue.filter((card) => isSuggestionsSession(card.originSessionId)).length,
    [overlayQueue],
  );
  // Subscribe once per window to avoid duplicate permission-memory and reviewer disclosures across tiles.
  // Re-applied decisions remain in window history, with one replaceable record per risk tier.
  const handleUserApprovalHit = useCallback((hit: UserApprovalHitPayload) => {
    const high = hit.verdictAtApproval === "high";
    const scope = hit.scope === "persistent" ? t("chatView.approvalScopePersistent")
      : hit.scope === "global" ? t("chatView.approvalScopeGlobal")
      : hit.scope === "run" ? t("chatView.approvalScopeRun") : t("chatView.approvalScopeSession");
    statusUpsertToast(`approval-memory-hit:${hit.verdictAtApproval}`, {
      severity: high || hit.verdictAtApproval === "medium" ? "warning" : "success",
      message: `${t("chatView.approvalMemoryApplied")} · ${hit.toolName} · ${scope} · ${hit.verdictAtApproval.toUpperCase()}`,
    });
  }, [statusUpsertToast, t]);
  const { reviewerSuggestion } = usePermissionSignals({ onUserApprovalHit: handleUserApprovalHit });
  const [exactDenyDraft, setExactDenyDraft] = useState<ExactDenyDraft | null>(null);
  // Only out-of-directory cards consume /allow proposals; other approval forms cannot display them.
  const approvalSentenceTarget = useMemo(() => {
    const inFocusedTile = approvalQueue.find((req) =>
      req.kind === "out-of-allowed-dir"
        && req.sessionId !== undefined
        && approvalClaims.ownerOf(req.sessionId) === chatGroups.focusedId);
    if (inFocusedTile !== undefined) return inFocusedTile;
    return pendingAnswers.unattributed.find((req) => req.kind === "out-of-allowed-dir") ?? null;
  }, [approvalQueue, approvalClaims, chatGroups.focusedId, pendingAnswers.unattributed]);
  const {
    proposedChoice: approvalProposedChoice,
    interceptSubmit: interceptApprovalSentence,
  } = useApprovalSentence({
    approvalRequest: approvalSentenceTarget,
    onNotice: (message: string) => focusedSession.appendSystemEntry(message),
  });
  const approvalProposal = useMemo(
    () => (approvalSentenceTarget !== null && approvalProposedChoice !== null
      ? { requestId: approvalSentenceTarget.id, choice: approvalProposedChoice }
      : null),
    [approvalSentenceTarget, approvalProposedChoice],
  );

  // Routine primary actions reach the card-owning tile through the registry.
  const { pluginViews, pluginCards, refreshViews, refreshCards } = usePluginMarketplace(api);

  // Restore plugin views only after the installed-view list confirms they still exist.
  const loadedPluginViewKeys = useMemo(
    () => pluginViews.map((view) => toViewKey(view)),
    [pluginViews],
  );
  // The new-pane navigation claim lasts one gesture.
  const newPaneTargetRef = useRef<string | null>(null);
  // The focused pane owns the active location; useActiveView owns restoration and persistence.
  /** Bare terminal/web destinations reuse an unshown surface before creating one; fresh always creates an instance. */
  const showInstanceView = useCallback((paneId: string, view: InstanceViewKey, fresh = false) => {
    if (viewRefusedFromAfar(view)) return;
    const kind = SURFACE_KIND_OF_VIEW[view];
    const shown = new Set(Object.values(chatGroups.contentById).map((content) => content.surface));
    const unshown = fresh
      ? undefined
      : [...mainSurfaces.surfaces].reverse().find((surface) => surface.kind === kind && !shown.has(surface.tabId)
        // A folder view lists one project: reuse only one of the project being worked in.
        && (kind !== "folder" || surface.projectRoot === surfaceProjectRootRef.current));
    let surface = unshown;
    if (!surface) {
      const projectRoot = surfaceProjectRoot();
      if (!projectRoot) return;
      surface = mainSurfaces.create(kind, { projectRoot });
    }
    chatGroups.setPaneContent(paneId, { view, surface: surface.tabId });
  }, [chatGroups, mainSurfaces, surfaceProjectRoot]);
  const activeViewPane = useMemo(() => ({
    view: chatGroups.contentById[chatGroups.focusedId]?.view ?? "home",
    navigate: (next: InlineViewKey) => {
      // Route within the creating event to avoid recording the new pane's blank conversation in history.
      const paneId = newPaneTargetRef.current ?? chatGroups.focusedId;
      if (isInstanceViewKey(next)) {
        // A new-pane gesture creates a surface instance instead of moving a running one.
        showInstanceView(paneId, next, newPaneTargetRef.current !== null);
        return;
      }
      chatGroups.setPaneContent(paneId, { view: next });
    },
  }), [chatGroups.contentById, chatGroups.focusedId, chatGroups.setPaneContent, showInstanceView]);
  const { activeView, setActiveView, restoresApplied: activeViewRestoresApplied } =
    useActiveView(api, loadedPluginViewKeys, activeViewPane);
  // Summed monotonic restore counters signal completion of either location half.
  const restoresApplied = activeViewRestoresApplied + settingsTabRestoresApplied;
  // History includes the settings tab and surface id so return visits resolve the same page or instance.
  const focusedSurface = chatGroups.contentById[chatGroups.focusedId]?.surface;
  // A location also names the project the window was in, so history can step back across a project switch (case 10).
  const selectedRoot = projectSelection.selection?.kind === "root" ? projectSelection.selection.root : undefined;
  const location = useMemo<ViewLocation>(() => {
    const base = toViewLocation(activeView, settingsTab);
    const withSurface = isInstanceViewKey(activeView) && focusedSurface ? { ...base, surface: focusedSurface } : base;
    return selectedRoot ? { ...withSurface, projectRoot: selectedRoot } : withSurface;
  }, [activeView, settingsTab, focusedSurface, selectedRoot]);
  // Restore both location halves so settings history returns to the recorded tab.
  const navigateToLocation = useCallback((to: ViewLocation) => {
    // A step back into another project switches to it first; a project removed since is not reopened.
    const selection = projectSelectionRef.current;
    if (to.projectRoot && selection.selection?.kind === "root" && !projectRootEquals(selection.selection.root, to.projectRoot)
      && findWorkspaceProject(workspaceProjectsRef.current, to.projectRoot)) {
      selection.selectRoot(to.projectRoot);
    }
    if (to.view === "settings") setSettingsTab(to.settingsTab ?? "llm");
    // Reuse a live surface; a closed one resolves as a bare destination.
    if (to.surface && mainSurfaces.surfaces.some((surface) => surface.tabId === to.surface)) {
      chatGroups.setPaneContent(chatGroups.focusedId, to);
      return;
    }
    setActiveView(to.view);
  }, [setSettingsTab, setActiveView, mainSurfaces.surfaces, chatGroups]);
  // Settings-section targets are one-shot events; persisting them would replay scrolling on every history visit.
  const [settingsSectionTarget, setSettingsSectionTarget] = useState<{
    tab: SettingsPath["tab"];
    section: string;
    onVisible?: () => void;
  } | null>(null);
  const handleSettingsSectionApplied = useCallback(() => {
    settingsSectionTarget?.onVisible?.();
    setSettingsSectionTarget(null);
  }, [settingsSectionTarget]);
  const navigateToSettingsPath = useCallback(
    (path: SettingsPath, onVisible?: () => void) => {
      navigateToLocation({ view: "settings", settingsTab: path.tab });
      setSettingsSectionTarget(path.section ? { tab: path.tab, section: path.section, onVisible } : null);
    },
    [navigateToLocation],
  );
  // A view deep in the tree (a file action whose setting is missing) asks for a setting to be shown.
  const welcomeFollowRef = useRef<((key: string) => void) | null>(null);
  useEffect(() => handleSettingsSectionRequests((request) => {
    // Settings opened from the model list Welcome is waiting for keep it waiting.
    welcomeFollowRef.current?.(settingsPresenceKey(newPaneTargetRef.current ?? chatGroupsRef.current.focusedId));
    navigateToSettingsPath({ tab: normalizeSettingsTab(request.tab), ...(request.section ? { section: request.section } : {}) });
  }), [navigateToSettingsPath]);
  // Refresh the list after a Suggestions card arrives so its row receives the attention count.
  const refreshSessionsOnSuggestion = useCallback(() => { void refreshSessions(); }, [refreshSessions]);
  const {
    addFireRef,
    dismissRef,
    runningRoutines,
    handlePluginPrimaryAction,
    handleContinueInNewConversation,
    handleAlertDismiss,
    handleRoutineAcknowledge,
    handleProposalAnswer,
  } = useRoutineOverlay({
    api, t, locale, registry: chatGroupSessions,
    onNavigateToSettings: navigateToSettingsPath,
    onSuggestionStaged: refreshSessionsOnSuggestion,
    getFocusedChatGroupId: () => chatGroupsRef.current.focusedId,
  });

  const viewHistory = useViewHistory(location, navigateToLocation, restoresApplied);
  useViewHistoryShortcuts(viewHistory);

  // Each project remembers where the window last was in it (case 10): a move made inside one project is recorded. Arriving in a
  // project (the launch, a switch) is not a move, so it writes nothing.
  const lastPlaceRef = useRef<{ root: string; view: string; surface: string | undefined } | undefined>(undefined);
  useEffect(() => {
    if (!selectedRoot) return;
    const previous = lastPlaceRef.current;
    lastPlaceRef.current = { root: selectedRoot, view: activeView, surface: location.surface };
    if (!previous || !projectRootEquals(previous.root, selectedRoot)) return;
    if (previous.view === activeView && previous.surface === location.surface) return;
    projectSelectionRef.current.recordLastView(selectedRoot, { view: activeView, ...(location.surface ? { surface: location.surface } : {}) });
  }, [selectedRoot, activeView, location.surface]);

  /** Switch to a project from the menu (case 10): the window shows where it last was there, else the project home. A terminal
   * or page that has closed since is not reopened under the old id; the home stands in for it. */
  const switchToProject = useCallback((root: string) => {
    const target = findWorkspaceProject(workspaceProjectsRef.current, root);
    if (!target) {
      statusPushToast({ severity: "error", message: t("sidebar.projectNotOpen") });
      return;
    }
    const selection = projectSelectionRef.current;
    selection.selectRoot(target.projectRoot);
    const last = selection.lastViewFor(target.projectRoot);
    const place = last ? isInlineViewKey(last.view) ? last.view : undefined : undefined;
    const liveSurface = last?.surface !== undefined && mainSurfaces.surfaces.some((surface) => surface.tabId === last.surface);
    if (!place || (isInstanceViewKey(place) && !liveSurface)) {
      navigateToLocation({ view: "project-home" });
      return;
    }
    navigateToLocation({ ...toViewLocation(place, settingsTab), ...(liveSurface ? { surface: last?.surface } : {}) });
  }, [mainSurfaces.surfaces, navigateToLocation, settingsTab, statusPushToast, t]);

  // New Chat is set up further down, with the conversation tiles it starts in.
  const handleNewChatRef = useRef<((project?: { projectRoot?: string; projectName?: string }, opening?: NewChatOpening) => Promise<boolean>) | undefined>(undefined);
  /** A launcher opens its surface in `project` (case 11–13): a new terminal starts in the project folder. */
  const launchInProject = useCallback((kind: SidebarLaunchKind, project: ProjectIdentity) => {
    if (kind === "chat") {
      void handleNewChatRef.current?.({ projectRoot: project.projectRoot, projectName: project.projectName });
      return;
    }
    const view = kind === "web" ? "web" : kind === "folder" ? "folder" : "terminal";
    // A terminal starts in its project's folder (case 13); a folder view lists that project.
    const surface = mainSurfaces.create(SURFACE_KIND_OF_VIEW[view], {
      projectRoot: project.projectRoot,
      ...(view === "terminal" ? { cwd: project.projectRoot } : {}),
    });
    chatGroups.setPaneContent(chatGroups.focusedId, { view, surface: surface.tabId });
  }, [chatGroups, mainSurfaces]);

  // A file explorer outside the main area (the side panel's tree) asks for a terminal in a folder: it opens beside the
  // focused pane when the canvas has room, otherwise in that pane, as the folder view's own "open terminal here" does.
  // An install command from settings opens the same way, in the project folder.
  useEffect(() => handleTerminalAtRequests(({ dir, projectRoot: requestedProjectRoot, command, installCommand }) => {
    const run = installCommand && installCommandAt(installCommand);
    const projectRoot = requestedProjectRoot ?? surfaceProjectRoot();
    if (!projectRoot) return;
    const terminal = mainSurfaces.create("terminal", { cwd: dir ?? projectRoot, projectRoot });
    if (command !== undefined) stageTerminalCommand(terminal.tabId, command);
    else if (run !== undefined) stageTerminalCommand(terminal.tabId, run, { submit: true });
    const location: ViewLocation = { view: "terminal", surface: terminal.tabId };
    const paneId = chatGroups.focusedId;
    const beside = chatGroups.canSplit && chatGroups.splitFits(paneId, "row", measuredCanvasSize(chatGroupCanvasRef.current))
      ? chatGroups.placeOnEdge(paneId, "right", location) : null;
    if (beside === null) chatGroups.setPaneContent(paneId, location);
  }), [chatGroups, mainSurfaces, surfaceProjectRoot]);

  // A view that names a project file (the side panel's tree) asks to see it in a folder view: a new one, opened where the
  // terminal request above opens, that walks to the path as a restored view walks back to where it was.
  useEffect(() => handleFolderViewAtRequests(({ path, projectRoot }) => {
    if (viewRefusedFromAfar("folder")) return;
    const folder = mainSurfaces.create("folder", { projectRoot });
    mainSurfaces.setFolderLocation(folder.tabId, { path: projectRoot, selection: path });
    const location: ViewLocation = { view: "folder", surface: folder.tabId };
    const paneId = chatGroups.focusedId;
    const beside = chatGroups.canSplit && chatGroups.splitFits(paneId, "row", measuredCanvasSize(chatGroupCanvasRef.current))
      ? chatGroups.placeOnEdge(paneId, "right", location) : null;
    if (beside === null) chatGroups.setPaneContent(paneId, location);
  }), [chatGroups, mainSurfaces]);

  // After a folder is added (case 08) or turns out to be a project already (case 09), the window switches to it once the
  // refreshed list holds it, and the notice offers the way back to where it was.
  const [projectAddedSwitch, setProjectAddedSwitch] =
    useState<{ root: string; alreadyOpen: boolean; previous: ProjectSelection | undefined } | null>(null);
  const handleProjectAdded = useCallback((root: string, alreadyOpen: boolean) => {
    setProjectAddedSwitch({ root, alreadyOpen, previous: projectSelectionRef.current.selection });
  }, []);
  useEffect(() => {
    if (!projectAddedSwitch) return;
    const project = findWorkspaceProject(workspaceProjects, projectAddedSwitch.root);
    if (!project) return;
    setProjectAddedSwitch(null);
    const { previous, alreadyOpen } = projectAddedSwitch;
    switchToProject(project.projectRoot);
    const back = previous && !(previous.kind === "root" && projectRootEquals(previous.root, project.projectRoot)) ? previous : undefined;
    statusPushToast({
      severity: "success",
      message: t(alreadyOpen ? "sidebar.projectAlreadyOpenSwitched" : "sidebar.projectAddedSwitched", { name: projectDisplayName(project) }),
      ...(back ? {
        action: {
          label: t("sidebar.projectBackToPrevious"),
          run: () => (back.kind === "all" ? projectSelectionRef.current.selectAll() : switchToProject(back.root)),
        },
      } : {}),
    });
  }, [projectAddedSwitch, workspaceProjects, switchToProject, statusPushToast, t, projectDisplayName]);

  const handleOpenPermanentDeny = useCallback((
    request: ApprovalRequest,
    verdictAtApproval: UserApprovalVerdict,
  ) => {
    setExactDenyDraft({
      requestId: request.id,
      toolName: request.toolName,
      args: request.args,
      source: request.source ?? "builtin",
      trustOrigin: request.trustOrigin,
      approvalCacheKey: request.approvalCacheKey,
      verdictAtApproval,
    });
    navigateToLocation({ view: "settings", settingsTab: "permissions" });
  }, [navigateToLocation]);

  const handleExactDenySaved = useCallback((requestId: string) => {
    setExactDenyDraft((current) => current?.requestId === requestId ? null : current);
    if (approvalQueue.some((req) => req.id === requestId)) {
      void handleApprovalDecide(requestId, "deny-once");
    }
  }, [approvalQueue, handleApprovalDecide]);

  useEffect(() => {
    if (exactDenyDraft && !approvalQueue.some((req) => req.id === exactDenyDraft.requestId)) {
      setExactDenyDraft(null);
    }
  }, [approvalQueue, exactDenyDraft]);

  const approvalSurface = useMemo<ApprovalSurfaceContextValue>(() => ({
    ...approvals,
    openPermanentDeny: handleOpenPermanentDeny,
    lockedRequestId: exactDenyDraft?.requestId ?? null,
    proposal: approvalProposal,
    reviewerSuggestion,
    notice: (message: string) => { statusPushToast({ severity: "warning", message }); },
  }), [approvals, handleOpenPermanentDeny, exactDenyDraft, approvalProposal, reviewerSuggestion, statusPushToast]);

  // Initial status supports sidebar badges; only mounted plugin views keep observing changes.
  const mountedAuthPluginIds = useMemo(() => chatGroups.groups.flatMap((group) => {
    const view = chatGroups.contentById[group.id]?.view;
    const parsed = view ? parseInlineViewKey(view) : null;
    return parsed?.kind === "plugin" ? [parsed.pluginId] : [];
  }), [chatGroups.groups, chatGroups.contentById]);
  const { statuses: pluginAuthStatuses, refresh: refreshPluginAuthStatus } = usePluginAuthStatuses(api, pluginCards, mountedAuthPluginIds);

  const { rolePresets, activePreset, activePresetId, setActivePresetId } = useRolePresets(api);
  const {
    starred,
    refreshStarred,
    starredMessages,
    handleToggleStar: starredToggle,
    isSessionStarred,
    handleToggleSessionStar,
  } = useStarred(api);
  const pinnedSessionIds = useMemo(() => starred.filter(item => item.messageIndex === -1).map(item => item.sessionId), [starred]);
  const handleProjectError = useCallback<ProjectErrorReporter>((operation, error, message) => {
    statusPushToast({
      severity: "error",
      message: formatIpcError(error, message, {
        // Unknown codes use a contextual fallback; the file-browser label avoids the menu label's trailing ellipsis.
        fallbackContext: operation === "add"
          ? t("chatPreviewRail.addProjectRoot")
          : operation === "remove"
            ? t("sidebar.projectMenuRemove")
            : operation === "new-chat"
              ? t("mainToolbar.newChat")
              : t("sidebar.projectsLabel"),
      }),
    });
  }, [statusPushToast, t]);

  // Toast project-list faults only on condition changes; clear the memory after recovery.
  const reportedListFault = useRef<string | null>(null);
  const reportProjectListFault = useCallback((code: string) => {
    if (reportedListFault.current === code) return;
    reportedListFault.current = code;
    handleProjectError("list", code);
  }, [handleProjectError]);

  // The last list read failed: the launchers say so and offer a retry rather than sitting disabled with no reason.
  const [projectListFailed, setProjectListFailed] = useState(false);
  const refreshWorkspaceProjects = useCallback(async () => {
    try {
      const result = await window.ave?.workspace?.listRoots?.();
      if (!result?.ok) {
        // Report unreadable project lists instead of silently presenting them as empty.
        if (result?.error) reportProjectListFault(result.error);
        setProjectListFailed(true);
        return;
      }
      setProjectListFailed(false);
      if (result.settingsFault) reportProjectListFault(result.settingsFault);
      else reportedListFault.current = null;
      const roots = Array.isArray(result.roots) ? result.roots : [];
      // The default project is hidden from display surfaces, so its fallback basename is never shown.
      const projects = workspaceRootsToProjects(result.defaultRoot, roots, t("sidebar.projectsLabel"));
      setWorkspaceProjects(projects);
    } catch {
      // The backend still defaults chat creation to the anchored workspace root.
      setProjectListFailed(true);
    }
  }, [reportProjectListFault, t]);

  useEffect(() => {
    void refreshWorkspaceProjects();
  }, [refreshWorkspaceProjects]);
  // Every add surface (sidebar, composer selector, side panel pick or drop) refreshes this one list.
  useEffect(() => registerProjectListRefresh(refreshWorkspaceProjects), [refreshWorkspaceProjects]);
  useEffect(() => registerProjectAdded(handleProjectAdded), [handleProjectAdded]);

  // 프로젝트 제거 (cases 29–31): preview, confirm when something would be lost, then close what pointed at the folder.
  const removeProject = useRemoveProject({
    surfacesIn: (root) => mainSurfaces.surfaces.filter((surface) => projectRootEquals(surface.projectRoot, root)).map((surface) => ({ tabId: surface.tabId, kind: surface.kind })),
    closeSurface: closeMainSurface,
    forgetProject: projectSelection.forgetProject,
    refreshProjects: refreshWorkspaceProjects,
    projectName: projectDisplayName,
    pushToast: statusPushToast,
    reportError: handleProjectError,
  });
  const requestRemoveProject = useCallback((project: ProjectIdentity) => {
    void removeProject.requestRemove(project);
  }, [removeProject.requestRemove]);
  // A project removed from outside (the app-control API): each window closes what pointed at it.
  useEffect(() => api.onWorkspaceRootRemoved(({ root }) => {
    void removeProject.removedElsewhere(root);
  }), [api, removeProject.removedElsewhere]);

  /** Main authorizes project roots; do not replace an explicit root missing from a stale renderer list. */
  const resolveKnownProject = useCallback((project: ProjectIdentity | undefined): ProjectIdentity | undefined => {
    if (!project) return undefined;
    return findWorkspaceProject(workspaceProjects, project) ?? project;
  }, [workspaceProjects]);

  const defaultWorkspaceProject = useMemo(
    () => defaultProjectFromProjects(workspaceProjects),
    [workspaceProjects],
  );
  // Focusing a conversation of another project switches to that project. The launch's first hydrated conversation does
  // not: the saved selection wins at launch.
  const followedSessionRef = useRef<string | undefined>(undefined);
  const focusedSessionRoot = projectIdentityFromPayload(currentSessionProject)?.projectRoot ?? defaultWorkspaceProject?.projectRoot;
  useEffect(() => {
    // Wait for the focused tile to hydrate; an unpublished tile does not imply the default project.
    if (!currentSessionId || !focusedSessionRoot || !projectSelection.selection) return;
    const seen = followedSessionRef.current;
    followedSessionRef.current = currentSessionId;
    if (seen === undefined || seen === currentSessionId) return;
    followProject(focusedSessionRoot);
  }, [currentSessionId, focusedSessionRoot, projectSelection.selection === undefined, followProject]);
  surfaceProjectRootRef.current = (activeProject ?? defaultWorkspaceProject)?.projectRoot;
  useLayoutEffect(() => {
    void api.setWorkBoardProjectScope(workBoardProjectRoot);
  }, [api, workBoardProjectRoot]);

  const handleOpenRoutineSession = useCallback(
    async (sessionId: string) => {
      // Switch from routines only after the requested conversation is reached.
      try {
        const loaded = await handleLoadSessionAndRefresh(sessionId);
        if (loaded !== false) setActiveView("home");
        return loaded;
      } catch (err) {
        console.warn("[ave] openRoutineSession failed:", errorMessage(err));
        return false;
      }
    },
    [handleLoadSessionAndRefresh, setActiveView],
  );

  useEffect(() => {
    if (!searchOpen) return;
    void refreshSessions();
    void refreshStarred();
  }, [refreshSessions, refreshStarred, searchOpen]);

  // Rows and pins changed from outside (the app-control API): refetch both.
  useEffect(() => api.onChatSessionsChanged(() => {
    void refreshSessions();
    void refreshStarred();
  }), [api, refreshSessions, refreshStarred]);

  // Refresh the conversation list when work-board runs start or end, or an item is deleted.
  useEffect(() => {
    const unsubscribeStarted = api.onWorkBoardRunStarted(() => void refreshSessions());
    const unsubscribeFinished = api.onWorkBoardRunFinished(() => void refreshSessions());
    const unsubscribeFailed = api.onWorkBoardRunFailed(() => void refreshSessions());
    // A deleted item's stage sessions are deleted with it (main), so its rows leave the list.
    const unsubscribeRemoved = api.onWorkBoardItemChanged(({ change }) => { if (change === "removed") void refreshSessions(); });
    return () => {
      unsubscribeStarted();
      unsubscribeFinished();
      unsubscribeFailed();
      unsubscribeRemoved();
    };
  }, [api, refreshSessions]);

  // Routine loops have no tile turn-end event; refresh their conversation rows separately.
  useEffect(() => {
    if (typeof api.onRoutineFired !== "function") return undefined;
    return api.onRoutineFired(() => void refreshSessions());
  }, [api, refreshSessions]);

  const {
    llmVendor,
    llmModel,
    llmContextWindow,
    llmOutputTokenLimit,
    llmInputLimit,
    autoCompactEnabled,
    llmRoutePricing,
    llmRouteModalities,
    llmImageTokenRoute,
    enableThinkingChat,
    processingDisplayLevel,
    busyEnterMode,
    llmReadyWithoutApiKey,
    retiredLlmProvider,
    deprecatedLlmModel,
    dismissDeprecatedLlmModel,
    idleMemoryNoticeVisible,
    idleMemoryNoticeUndelivered,
    dueSoonReminderOn,
    markIdleMemoryNotice,
    subscriptionRuntimePolicy,
    refresh: refreshLlmSettings,
    settingsLoaded,
    toggleThinking,
    activeChatModel,
  } = settings;
  const marketplaceRecovery = useMarketplaceContentRecovery();
  const settingsUnread = activeChatModel?.kind === "none" && activeChatModel.reason === "settings-not-read";
  useEffect(() => {
    // Without the settings the install list cannot be judged either; the composer names that one cause.
    if (marketplaceRecovery && !settingsUnread) {
      statusUpsertToast("marketplace-content-recovery", {
        severity: "warning",
        message: t(marketplaceRecovery === "restart" ? "gitMarketplace.contentRestart" : marketplaceRecovery === "packages" ? "gitMarketplace.contentRecovery" : "gitMarketplace.contentInventoryHeld"),
      });
    } else notificationHistory.clear("marketplace-content-recovery");
  }, [marketplaceRecovery, settingsUnread, notificationHistory, statusUpsertToast, t]);
  const {
    activeSubscriptionRuntime,
    subscriptionSelected: subscriptionRuntimeSelected,
    chatReady: subscriptionChatReady,
  } = subscriptionRuntimePolicy;
  const chatReadyWithoutApiKey = subscriptionRuntimeSelected
    ? subscriptionChatReady === true
    : llmReadyWithoutApiKey;
  // Hide billing/context projections until the authoritative runtime snapshot loads.
  const apiUsageProjectionAvailable = settingsLoaded && !subscriptionRuntimeSelected;
  const handleIdleMemoryNoticeSeen = useCallback(() => {
    void markIdleMemoryNotice("seen").catch(() => {
      statusPushToast({ severity: "error", message: t("useSettingsOrchestration.saveFailed") });
    });
  }, [markIdleMemoryNotice, statusPushToast, t]);
  // Not saved means not told: the idle work keeps waiting and the next session records it.
  const handleIdleMemoryNoticeDelivered = useCallback(() => { void markIdleMemoryNotice("delivered").catch(() => {}); }, [markIdleMemoryNotice]);
  const openIdleMemorySettings = useCallback(() => navigateToSettingsPath({ tab: "agent-setup", section: "agent-background" }), [navigateToSettingsPath]);
  const openMemoryView = useCallback(() => setActiveView("memory"), [setActiveView]);
  const effectiveLlmReady = useMemo(
    () => {
      // Subscription readiness alone authorizes sending; pending or failed selections must not fall back to stale API keys.
      if (subscriptionRuntimeSelected) return subscriptionChatReady === true;
      // A removed provider keeps API chat unavailable until the user selects a replacement.
      if (retiredLlmProvider) return false;
      return effectiveHasApiKey === null
        ? (chatReadyWithoutApiKey ? true : null)
        : effectiveHasApiKey || chatReadyWithoutApiKey;
    },
    [effectiveHasApiKey, chatReadyWithoutApiKey, subscriptionChatReady, subscriptionRuntimeSelected, retiredLlmProvider],
  );
  useGuideMilestoneEvents({
    completeMilestone: onboarding.completeMilestone,
    providerReady: effectiveLlmReady,
  });
  const subscriptionUnavailableProvider = subscriptionRuntimePolicy.unavailableProvider;
  const subscriptionPendingProvider = subscriptionRuntimePolicy.pendingProvider;
  // Use activeChatModel for readiness, and wait for the settings snapshot before showing configuration alerts.
  const chatModelConfigured = settingsLoaded && activeChatModel
    ? activeChatModel.kind !== "none"
    : null;
  const subscriptionImageAttachmentProvider = subscriptionRuntimePolicy.imageAttachmentProvider;
  const subscriptionFileAttachmentProvider = subscriptionRuntimePolicy.fileAttachmentProvider;
  const {
    handleViewSelect,
    pluginPaneFor,
  } = usePluginViewRouting({
    api, t, activeView, setActiveView,
    pluginViews, pluginCards, pluginAuthStatuses, refreshPluginAuthStatus,
    statusPushToast,
  });
  openProjectHomeRef.current = () => handleViewSelect("project-home");

  // Resolve plugin path labels from declared titles so sidebar and toolbar agree.
  const viewNav = useMemo(() => {
    const deps = {
      t,
      pluginViewLabel: (viewKey: string) => {
        const view = pluginViews.find((candidate) => toViewKey(candidate) === viewKey);
        return view ? getPluginViewLabel(view, locale) : undefined;
      },
      // Default-workspace sessions are plain chats; only named projects label the root crumb.
      sessionProject: activeProject && !activeProject.isDefault ? activeProject : undefined,
    };
    // History buttons name their destinations even when the path cannot fit, and the project when the step crosses into
    // another one (case 10).
    const destinationLabel = (target: ViewLocation | null) => {
      if (!target) return undefined;
      const label = viewLocationBreadcrumb(target, deps).at(-1)?.label;
      const otherProject = target.projectRoot && !projectRootEquals(target.projectRoot, location.projectRoot)
        ? findWorkspaceProject(workspaceProjects, target.projectRoot)
        : undefined;
      return otherProject && label ? `${projectDisplayName(otherProject)} / ${label}` : label;
    };
    return {
      segments: viewLocationBreadcrumb(location, deps),
      canGoBack: viewHistory.canGoBack,
      canGoForward: viewHistory.canGoForward,
      backLabel: destinationLabel(viewHistory.backTo),
      forwardLabel: destinationLabel(viewHistory.forwardTo),
      onBack: viewHistory.goBack,
      onForward: viewHistory.goForward,
      onSelectSegment: navigateToLocation,
    };
  }, [location, t, locale, pluginViews, viewHistory, navigateToLocation, activeProject, workspaceProjects, projectDisplayName]);

  // Share conversation actions between headers and sidebar menus. Plugin-grid auth indicators follow manifest.auth and live
  // status.
  const pluginEntries = useMemo<PluginEntry[]>(() => {
    const viewEntries: PluginEntry[] = pluginViews.map((view): PluginEntry => {
      const card = pluginCards.find((candidate) => candidate.id === view.pluginId);
      return {
        viewKey: toViewKey(view),
        pluginId: view.pluginId,
        loadStatus: card?.loadStatus,
        preparationStatus: card?.preparationStatus,
        label: getPluginViewLabel(view, locale),
        icon: view.icon,
        iconText: view.iconText,
        unauthed: pluginAuthStatuses.get(view.pluginId)?.kind === "unauthed",
      };
    });
    const viewKeys = new Set(viewEntries.map((entry) => entry.viewKey));
    const viewPluginIds = new Set(
      viewEntries
        .map((entry) => entry.pluginId)
        .filter((pluginId): pluginId is string => typeof pluginId === "string" && pluginId.length > 0),
    );
    const preparingCardEntries = pluginCards.flatMap((card) => {
      if (card.loadStatus !== "preparing") return [];
      return (card.uiExtensions ?? [])
        .map((extension): PluginEntry | null => {
          const viewKey = `plugin:${card.id}:${extension.id}`;
          if (viewKeys.has(viewKey)) return null;
          return {
            viewKey,
            pluginId: card.id,
            loadStatus: card.loadStatus,
            preparationStatus: card.preparationStatus,
            label: getPluginViewLabel({ pluginId: card.name, extension }, locale),
            icon: card.icon,
            iconText: card.iconText,
            unauthed: false,
          };
        })
        .filter((entry): entry is PluginEntry => entry !== null);
    });
    const failedCardEntries = pluginCards.flatMap((card): PluginEntry[] => {
      if (card.loadStatus !== "failed" || viewPluginIds.has(card.id)) return [];
      return [{
        viewKey: toPluginDoctorViewKey(card.id),
        pluginId: card.id,
        loadStatus: card.loadStatus,
        label: card.name,
        icon: card.icon,
        iconText: card.iconText,
        unauthed: false,
        doctorRequired: true,
      }];
    });
    return [...viewEntries, ...preparingCardEntries, ...failedCardEntries];
  }, [pluginViews, pluginAuthStatuses, pluginCards, locale]);

  const failedPluginCards = useMemo(() => {
    const pluginIdsWithViews = new Set(pluginViews.map((view) => view.pluginId));
    return pluginCards.filter((card) =>
      card.loadStatus === "failed" && !pluginIdsWithViews.has(card.id)
    );
  }, [pluginCards, pluginViews]);

  // Keep disabled sidebar extensions visible as settings shortcuts even though they have no live view.
  const inactivePluginCards = useMemo(() => {
    const pluginIdsWithViews = new Set(pluginViews.map((view) => view.pluginId));
    return pluginCards.filter((card) =>
      card.loadStatus === "disabled"
      && !pluginIdsWithViews.has(card.id)
      && (card.uiExtensions?.length ?? 0) > 0
    );
  }, [pluginCards, pluginViews]);

  const [approvalFocusId, setApprovalFocusId] = useState<string | null>(null);
  useEffect(() => {
    if (approvalFocusId === null || activeView !== "home") return;
    if (!approvalQueue.some((request) => request.id === approvalFocusId)) {
      setApprovalFocusId(null);
      return;
    }
    const panel = [...document.querySelectorAll<HTMLElement>('[data-testid="tool-approval-panel"]')]
      .find((element) => element.dataset.approvalRequestId === approvalFocusId && !element.closest('[data-visible="false"]'));
    if (!panel) return;
    panel.scrollIntoView?.({ block: "nearest" });
    panel.focus();
    setApprovalFocusId(null);
  }, [approvalFocusId, activeView, tileSessions, approvalQueue]);

  const notificationNavigationRef = useRef({ approvalQueue, approvalClaims, tileSessions, handleLoadSessionAndRefresh,
    handleViewSelect, setActiveView, focusChatGroup, setPaneContent: chatGroups.setPaneContent });
  notificationNavigationRef.current = { approvalQueue, approvalClaims, tileSessions, handleLoadSessionAndRefresh,
    handleViewSelect, setActiveView, focusChatGroup, setPaneContent: chatGroups.setPaneContent };
  useEffect(() => {
    if (typeof api.onNotificationClicked !== "function") return undefined;
    return api.onNotificationClicked((payload) => {
      const { approvalQueue, approvalClaims, tileSessions, handleLoadSessionAndRefresh,
        handleViewSelect, setActiveView, focusChatGroup, setPaneContent } = notificationNavigationRef.current;
      const contextRef = payload.contextRef;
      if (payload.kind === "approval" || contextRef?.approvalId) {
        const request = approvalQueue.find((entry) => entry.id === contextRef?.approvalId);
        const sessionId = request?.sessionId ?? contextRef?.sessionId;
        if (request) setApprovalFocusId(request.id);
        if (sessionId) {
          const owner = approvalClaims.ownerOf(sessionId);
          if (owner !== null) {
            if (tileSessions.some((tile) => tile.chatGroupId === owner)) {
              focusChatGroup(owner);
              setPaneContent(owner, { view: "home" });
            } else setActiveView("home");
            if (!request && approvalQueue.length === 0) setRecentlyDeniedOpen(true);
            return;
          }
          void handleLoadSessionAndRefresh(sessionId).then((reached) => {
            if (reached !== false) {
              notificationNavigationRef.current.setActiveView("home");
              if (!request && approvalQueue.length === 0) setRecentlyDeniedOpen(true);
            }
          });
        } else {
          setActiveView("home");
          if (approvalQueue.length === 0) setRecentlyDeniedOpen(true);
        }
        return;
      }
      if (contextRef?.sessionId) {
        setActiveView("home");
        void handleLoadSessionAndRefresh(contextRef.sessionId);
        return;
      }
      if (payload.kind === "routine" || contextRef?.routineId) {
        handleViewSelect("routines");
        return;
      }
      if (payload.kind === "ask-user" || contextRef?.questionId) {
        setActiveView("home");
        return;
      }
      setActiveView("home");
    });
  }, [api]);

  // Settings remains inline at every width; reselecting it changes the tab without remounting.
  const onOpenSettings = useCallback((tab = "llm") => {
    setSettingsTab(normalizeSettingsTab(tab));
    setActiveView("settings");
  }, []);
  const [pluginSettingsRequest, setPluginSettingsRequest] = useState<{ pluginId: string } | null>(null);
  const openPluginSettings = useCallback((pluginId: string) => {
    setPluginSettingsRequest({ pluginId });
    onOpenSettings("plugin-config");
  }, [onOpenSettings]);
  // One-shot like section targets, so a later visit to settings does not select the plugin again.
  const clearPluginSettingsRequest = useCallback(() => setPluginSettingsRequest(null), []);
  // Updates install only through marketplace review.
  const reviewMarketplaceUpdates = useCallback((updates: PackageUpdateView[]) => {
    requestUpdateReview(updates);
    onOpenSettings("marketplace");
  }, [onOpenSettings]);

  const handleViewSelectWithDoctor = useCallback((key: string) => {
    // Disabled-plugin rows open their settings toggle without a warning toast.
    if (parsePluginSettingsViewKey(key)) {
      onOpenSettings("plugin-config");
      return;
    }
    const doctorPluginId = parsePluginDoctorViewKey(key);
    if (doctorPluginId) {
      const card = pluginCards.find((candidate) => candidate.id === doctorPluginId);
      statusPushToast({
        severity: "warning",
        message: t("app.pluginDoctorRequiredToast", { label: card?.name ?? doctorPluginId }),
      });
      onOpenSettings("plugin-config");
      return;
    }
    handleViewSelect(key);
  }, [handleViewSelect, onOpenSettings, pluginCards, statusPushToast, t]);

  // Board-item targets are consumed once rather than persisted as history locations.
  const [workBoardFocusItemId, setWorkBoardFocusItemId] = useState<number | null>(null);
  const openWorkBoardItem = useCallback((itemId: number) => {
    handleViewSelectWithDoctor("work-board");
    setWorkBoardFocusItemId(itemId);
  }, [handleViewSelectWithDoctor]);
  // A request another surface hands the board, consumed once: the project home's 작업 추가 opens the board's own add dialog.
  const [workBoardRequest, setWorkBoardRequest] = useState<WorkBoardRequest | null>(null);
  const requestWorkBoard = useCallback((request: WorkBoardRequest) => {
    handleViewSelectWithDoctor("work-board");
    setWorkBoardRequest(request);
  }, [handleViewSelectWithDoctor]);

  // 확인 필요 navigation targets are one-shot, like board items: the popover opens the stack and names the card to focus. A project item
  // opens in its own project's home, so the window switches to that project first; a shared item opens in the project being viewed.
  const [workApprovalFocusKey, setWorkApprovalFocusKey] = useState<string | null>(null);
  const [workApprovalShowAll, setWorkApprovalShowAll] = useState(false);
  const openBoardProject = useCallback((root: string): boolean => {
    const project = findWorkspaceProject(workspaceProjectsRef.current, root);
    if (!project) return false;
    projectSelectionRef.current.selectRoot(project.projectRoot);
    return true;
  }, []);
  const openWorkApprovals = useCallback((target: { key: string; projectRoot: string | undefined } | "all") => {
    handleViewSelectWithDoctor("work-board");
    if (target === "all") {
      setWorkApprovalShowAll(true);
      return;
    }
    // Only a project that is still open is selected; a shared item opens in the project being viewed.
    if (target.projectRoot !== undefined) {
      if (!openBoardProject(target.projectRoot)) return;
    }
    setWorkApprovalFocusKey(target.key);
  }, [handleViewSelectWithDoctor, openBoardProject]);
  // "스케줄에서 열기": the routine surface, scrolled to and focusing that routine.
  const [routineFocusId, setRoutineFocusId] = useState<string | null>(null);
  const openRoutine = useCallback((routineId: string) => {
    handleViewSelect("routines");
    setRoutineFocusId(routineId);
  }, [handleViewSelect]);
  // The project home hosts the same 확인 필요 stack as the board, with the same actions; "추가하고 계획" hands the new item to the
  // board, whose run state shows the run.
  const homeApprovalActions = useMemo(() => workApprovalActions(api, {
    afterAccept: async () => {},
    runItem: (itemId) => requestWorkBoard({ kind: "run", itemId }),
    openRoutine,
  }), [api, requestWorkBoard, openRoutine]);

  /** Side-chat requests are one-shot events; nonce distinguishes repeated requests for the same ids. */
  const [openSubAgentSession, setOpenSubAgentSession] = useState<SessionSummary | null>(null);
  const [sideChatOpenRequest, setSideChatOpenRequest] = useState<SideChatOpenRequest | null>(null);
  const sideChatRequestNonce = useRef(0);
  const openSideChat = useCallback(async (sideChatSessionId: string, originSessionId?: string) => {
    // Reach the parent conversation when possible; otherwise show the side chat beside the focused conversation.
    if (originSessionId !== undefined) {
      try {
        const loaded = await handleLoadSessionAndRefresh(originSessionId);
        if (loaded !== false) setActiveView("home");
      } catch (err) {
        console.warn("[ave] openSideChat parent load failed:", errorMessage(err));
      }
    } else {
      setActiveView("home");
    }
    setSideChatOpenRequest({
      chatGroupId: chatGroupsRef.current.focusedId,
      sessionId: sideChatSessionId,
      nonce: ++sideChatRequestNonce.current,
    });
  }, [handleLoadSessionAndRefresh, setActiveView]);

  /** Create and navigate in one commit to avoid a blank history entry; retain ordinary auth and duplicate-view gates. */
  const openViewInNewPane = useCallback((key: string) => {
    // Reject invalid destinations before allocating a pane.
    const parsed = parseInlineViewKey(key);
    if (!parsed) {
      console.warn(`[nav] ignoring unknown view key '${key}'`);
      return;
    }
    if (chatGroups.paneShowing({ view: parsed.key }) === undefined) {
      const opened = chatGroups.openPane(
        chatGroups.focusedId,
        measuredCanvasSize(chatGroupCanvasRef.current),
      );
      if (opened === null) {
        statusPushToast({ severity: "warning", message: t("app.newPaneNoRoom") });
        return;
      }
      newPaneTargetRef.current = opened;
    }
    try {
      handleViewSelectWithDoctor(key);
    } finally {
      // Clear the navigation claim after this event so deferred sign-in cannot capture unrelated navigation.
      newPaneTargetRef.current = null;
    }
  }, [chatGroups, handleViewSelectWithDoctor, statusPushToast, t]);

  // Leaving home closes the side panel; opening it elsewhere first returns home. Inline settings saves refresh live
  // configuration directly.
  const handleInlineSettingsSaved = useCallback(() => {
    void checkApiKey();
    void refreshLlmSettings();
  }, [checkApiKey, refreshLlmSettings]);

  // A memory notice's 보기 opens the memory panel searching for that memory.
  const [memoryMessageReveal, setMemoryMessageReveal] = useState<ChatMessageRevealRequest | null>(null);
  const memoryMessageRevealNonce = useRef(0);
  const handleMemoryMessageRevealHandled = useCallback((nonce: number) => {
    setMemoryMessageReveal((current) => current?.nonce === nonce ? null : current);
  }, []);
  const [memoryPanelQuery, setMemoryPanelQuery] = useState<{ text: string; nonce: number } | null>(null);
  const handleOpenMemory = useCallback((query: string) => {
    setMemoryPanelQuery((current) => ({ text: query, nonce: (current?.nonce ?? 0) + 1 }));
    setActiveView("memory");
  }, [setActiveView]);
  // Getting Started and Welcome reach existing surfaces only; none of these completes a milestone by itself.
  // The focused pane's composer, not the first one in the document: it takes focus once its view has drawn it. Focus stays
  // inside this window.
  const focusComposer = useCallback(() => {
    chatGroupSessions.read(chatGroupsRef.current.focusedId)?.focusComposer();
  }, [chatGroupSessions]);
  const goToChat = useCallback(() => {
    setActiveView("home");
    focusComposer();
  }, [setActiveView, focusComposer]);
  const openGettingStarted = useCallback(() => onOpenSettings("getting-started"), [onOpenSettings]);
  // Welcome finishing into Getting Started hands focus on into the guide, which takes it once it is drawn.
  const guideFocusRequestedRef = useRef(false);
  const [guideFocusRequestSeq, setGuideFocusRequestSeq] = useState(0);
  const takeGuideFocusRequest = useCallback(() => {
    const requested = guideFocusRequestedRef.current;
    guideFocusRequestedRef.current = false;
    return requested;
  }, []);
  const { markReleaseSeen } = onboarding;
  // Seen is recorded once the notes are on screen, not on the click.
  const openOwnComputers = useCallback(() => navigateToSettingsPath({ tab: "remote-surfaces", section: "remote-own-computers" }), [navigateToSettingsPath]);
  const openReleaseNotes = useCallback((id: ReleaseScenarioId) => navigateToSettingsPath(
    { tab: "getting-started", section: "getting-started-release-notes" },
    () => markReleaseSeen(id),
  ), [markReleaseSeen, navigateToSettingsPath]);
  const openGettingStartedFocused = useCallback(() => {
    guideFocusRequestedRef.current = true;
    setGuideFocusRequestSeq((seq) => seq + 1);
    openGettingStarted();
  }, [openGettingStarted]);
  useGettingStartedShortcut(openGettingStarted);
  const openProviderSettings = useCallback(
    () => navigateToSettingsPath({ tab: "llm", section: "llm-providers" }),
    [navigateToSettingsPath],
  );
  // Welcome follows the Settings view in the pane the route goes to (the focused one, or a pane being created), not focus.
  const openWelcomeProviderSettings = useCallback(() => {
    const paneId = newPaneTargetRef.current ?? chatGroupsRef.current.focusedId;
    welcomeFollowRef.current = null;
    openProviderSettings();
    return settingsPresenceKey(paneId);
  }, [openProviderSettings]);
  const openModelPicker = useCallback(() => {
    setActiveView("home");
    return requestModelPicker(chatGroupSessions.read(chatGroupsRef.current.focusedId)?.currentSessionId ?? "");
  }, [chatGroupSessions, setActiveView]);
  const openWelcomeModelPicker = useCallback((follow: (key: string) => void) => {
    welcomeFollowRef.current = follow;
    return openModelPicker();
  }, [openModelPicker]);
  const openGuideDestination = useCallback((destination: GuideDestination) => {
    switch (destination) {
      case "provider": openProviderSettings(); return;
      case "chat": goToChat(); return;
      case "terminal": showInstanceView(chatGroupsRef.current.focusedId, "terminal"); return;
      case "browser": showInstanceView(chatGroupsRef.current.focusedId, "web"); return;
      case "work-board": handleViewSelectWithDoctor("work-board"); return;
      case "memory": handleViewSelectWithDoctor("memory"); return;
      case "marketplace": navigateToSettingsPath({ tab: "marketplace", section: "marketplace-inventory" }); return;
      case "agent-setup": navigateToSettingsPath({ tab: "agent-setup" }); return;
      case "document-engine": navigateToSettingsPath({ tab: "about", section: "chat-documents" }); return;
    }
  }, [goToChat, handleViewSelectWithDoctor, navigateToSettingsPath, openProviderSettings, showInstanceView]);
  const gettingStarted = useMemo<GettingStartedModel>(() => ({
    state: onboarding.tourState,
    open: openGuideDestination,
    setHidden: onboarding.setGuideHidden,
    replayWelcome: onboarding.replayWelcome,
    focusRequestSeq: guideFocusRequestSeq,
    takeFocusRequest: takeGuideFocusRequest,
    replayGuide: onboarding.replayGuide,
    setTipsEnabled: onboarding.setTipsEnabled,
    whatsNew: onboarding.whatsNew,
  }), [onboarding.tourState, onboarding.setGuideHidden, onboarding.replayWelcome, onboarding.replayGuide, onboarding.setTipsEnabled,
    onboarding.whatsNew, openGuideDestination, guideFocusRequestSeq, takeGuideFocusRequest]);

  // The search belongs to that one opening: the panel opened later from the sidebar starts empty.
  useEffect(() => {
    if (activeView !== "memory") setMemoryPanelQuery(null);
  }, [activeView]);

  const isNewChatGroupBusy = useCallback((id: string) => {
    const tile = chatGroupSessions.read(id);
    return !tile?.currentSessionId || tile.streaming || workingSessions.has(tile.currentSessionId);
  }, [chatGroupSessions, workingSessions]);
  useEffect(() => {
    const capacity = newChatNotice?.capacity;
    if (!capacity) return;
    if (chatGroups.groups.length < capacity.groupCount || capacity.busyGroupIds.some((id) => !isNewChatGroupBusy(id))) {
      dismissNewChatNotice(newChatNotice.toast);
    }
  }, [chatGroups.groups, dismissNewChatNotice, isNewChatGroupBusy, newChatNotice]);

  const handleNewChat = useCallback(async (project?: { projectRoot?: string; projectName?: string }, opening?: NewChatOpening, keepsPickedModel = false): Promise<boolean> => {
    if (!canLaunchNewChat()) return false;
    const groups = chatGroupsRef.current;
    const sourceId = groups.focusedId;
    const sourceContent = groups.contentById[sourceId];
    const source = chatGroupSessions.read(sourceId);
    if (source?.hasActiveComposition?.()) return false;
    const nextProject = resolveKnownProject(projectIdentityFromPayload(project)) ?? activeProject ?? defaultWorkspaceProject;
    const projectPayload = nextProject
      ? { projectRoot: nextProject.projectRoot, projectName: nextProject.projectName }
      : undefined;
    let request: NewChatRequest;
    let focusOwner: Element | null;
    let launcherFocus: Element | null;
    let destination: string | undefined;
    let reservation: string | undefined;
    const ownsOrigin = () => chatGroupsRef.current.focusedId === sourceId
      && chatGroupsRef.current.contentById[sourceId] === sourceContent
      && leafIds(chatGroupsRef.current.tree).includes(sourceId);
    const ownsFocus = () => {
      const active = document.activeElement;
      return active === focusOwner || active === document.body || active === launcherFocus
        // Pointer focus can reach a launcher before its click dispatches.
        || Boolean(active?.closest("[data-new-chat-launcher]"));
    };
    const isCurrent = () => newChatRequestRef.current === request && request.ownsPane();
    const settle = (restoreFocus = false) => {
      if (newChatRequestRef.current !== request) return;
      newChatRequestRef.current = null;
      setNewChatDeparture((current) => current === request ? null : current);
      if (destination) setNewChatFocus(null);
      if (reservation) {
        releaseChatGroupLoop(reservation);
        reservation = undefined;
      }
      if (restoreFocus && ownsOrigin() && ownsFocus()) {
        const textarea = chatGroupSessions.read(sourceId)?.composerTextarea?.();
        if (textarea && (sourceContent?.view ?? "home") === "home") textarea.focus({ preventScroll: true });
      }
    };
    const claim = () => {
      launcherFocus = null;
      request = {
        sourceId,
        ownsPane: () => destination === undefined ? ownsOrigin() : (
          chatGroupsRef.current.focusedId === destination
          && (chatGroupsRef.current.contentById[destination]?.view ?? "home") === "home"
        ),
        allowLauncherFocus: () => { launcherFocus = document.activeElement; },
        cancel: () => settle(),
      };
      newChatRequestRef.current = request;
      setNewChatDeparture(request);
      setNewChatNotice(null);
      const textarea = source?.composerTextarea?.();
      if (textarea && (sourceContent?.view ?? "home") === "home") textarea.focus({ preventScroll: true });
      focusOwner = document.activeElement;
    };
    claim();

    const showRefusal = (error: string, retryHistory?: () => Promise<boolean>) => {
      if (!isCurrent()) return;
      const retry = retryHistory && (() => {
        if (newChatRequestRef.current || !ownsOrigin()) return;
        claim();
        void retryHistory().finally(() => { if (!destination) settle(true); });
      });
      const capacity = error === "chat-group-limit-reached";
      const groups = chatGroupsRef.current.groups;
      const busyGroupIds = groups.map(({ id }) => id).filter(isNewChatGroupBusy);
      const allBusy = groups.length === MAX_CHAT_GROUPS && busyGroupIds.length === MAX_CHAT_GROUPS;
      const message = capacity
        ? t(allBusy ? "app.newChatAllSlotsBusy" : "app.newChatSlotsUnavailable", { count: MAX_CHAT_GROUPS })
        : retry
          ? t("app.newChatVerificationFailed")
          : t("app.newChatRefused", { reason: formatIpcError(error, undefined) });
      const toast: ToastItem = {
        id: "new-chat-refusal", message, severity: capacity ? "warning" : "error", expiresAt: Infinity,
        ...(retry ? { action: { label: t("app.newChatRetryVerification"), run: retry } } : {}),
      };
      setNewChatNotice({
        groupId: sourceId, toast,
        ...(capacity ? { capacity: { groupCount: groups.length, busyGroupIds } } : {}),
      });
      statusPushToast({ severity: toast.severity, message });
      settle(true);
    };
    const reveal = (id: string, sessionId: string, history?: LiveChatHistory) => {
      if (!isCurrent() || !ownsFocus()) { settle(); return false; }
      const current = chatGroupsRef.current;
      if (history) {
        if (!current.revealNewChatGroup(id, sourceId, measuredCanvasSize(chatGroupCanvasRef.current))) return false;
        reservation = undefined;
        setCreatedChats((existing) => new Map(existing).set(id, { history, opening }));
      } else {
        if (!leafIds(current.tree).includes(id)) return false;
        current.focus(id);
      }
      newPaneTargetRef.current = id;
      try { setActiveView("home"); } finally { newPaneTargetRef.current = null; }
      destination = id;
      followProject(nextProject?.projectRoot);
      setNewChatFocus({
        groupId: id, sessionId, canFocus: ownsFocus,
        onFocused: () => settle(), onUnavailable: request.cancel,
      });
      return true;
    };

    const tryMounted = async (id: string): Promise<boolean | "unavailable"> => {
      const tile = chatGroupSessions.read(id);
      if (!tile || isNewChatGroupBusy(id) || tile.hasUnsentInput?.() !== false) return "unavailable";
      let unavailable = false;
      const started = await tile.startNewChat(projectPayload, opening, {
        acceptsDraft: id === sourceId,
        keepsPickedModel: keepsPickedModel && id === sourceId,
        preserveResumeTarget: id !== sourceId && id === MAIN_CHAT_GROUP_ID && !isSecondaryMainWindow(),
        isCurrent: () => isCurrent() && ownsFocus(),
        onUnavailable: () => { unavailable = true; },
        onRefused: showRefusal,
        onBindingRead: (sessionId) => {
          if (chatGroupsRef.current.focusedId === id) followedSessionRef.current = sessionId;
        },
        onVerified: (sessionId) => { reveal(id, sessionId); },
      });
      return unavailable ? "unavailable" : started;
    };
    const createGroup = async (id: string, retainedPrimary = false): Promise<boolean | "capacity"> => {
      const groupApi = chatGroupApi(api, id);
      if (!retainedPrimary) reservation = id;
      try {
        let previousSessionId: string | undefined;
        if (retainedPrimary) {
          const previous = await groupApi.chatGetHistory();
          if (!isCurrent()) return false;
          if (isRefusedChatHistory(previous) || !previous.sessionId || !Array.isArray(previous.messages)) {
            showRefusal("session-mismatch");
            return false;
          }
          previousSessionId = previous.sessionId;
        }
        const created = retainedPrimary
          ? await groupApi.chatNew(projectPayload, { preserveResumeTarget: true })
          : await groupApi.chatNew(projectPayload);
        if (!isCurrent()) return false;
        if (!created.ok) {
          if (created.error === "chat-group-limit-reached" || (retainedPrimary && isChatNewResetUnavailable(created.error))) return "capacity";
          showRefusal(created.error);
          return false;
        }
        for (let index = 0; index < 2 && isCurrent(); index++) {
          const history = await groupApi.chatGetHistory().catch(() => null);
          if (!history || isRefusedChatHistory(history) || !history.sessionId || !Array.isArray(history.messages)
            || (retainedPrimary ? history.sessionId === previousSessionId : history.messages.length !== 0)) continue;
          if (!reveal(id, history.sessionId, history)) return false;
          void refreshSessions();
          return true;
        }
        showRefusal("session-mismatch");
        return false;
      } catch {
        showRefusal("session-mismatch");
        return false;
      }
    };

    try {
      if (groups.groups.length === MAX_CHAT_GROUPS && groups.groups.every(({ id }) => isNewChatGroupBusy(id))) {
        showRefusal("chat-group-limit-reached");
        return false;
      }
      const inPlace = await tryMounted(sourceId);
      if (inPlace !== "unavailable") return inPlace;
      const candidates = groups.groups.filter(({ id }) => id !== sourceId);
      for (const candidate of [...candidates.filter(({ hidden }) => hidden), ...candidates.filter(({ hidden }) => !hidden)]) {
        if (!isCurrent()) return false;
        const result = await tryMounted(candidate.id);
        if (result !== "unavailable") return result;
      }
      if (!isCurrent()) return false;
      if (chatGroupsRef.current.groups.length < MAX_CHAT_GROUPS) {
        const result = await createGroup(groups.reserveGroupId());
        if (result !== "capacity") return result;
        if (reservation) releaseChatGroupLoop(reservation);
        reservation = undefined;
        if (!isSecondaryMainWindow() && !chatGroupsRef.current.conversationIds.has(MAIN_CHAT_GROUP_ID)) {
          const restored = await createGroup(MAIN_CHAT_GROUP_ID, true);
          if (restored !== "capacity") return restored;
        }
      }
      showRefusal("chat-group-limit-reached");
      return false;
    } finally {
      if (!destination) settle(true);
    }
  }, [
    activeProject, api, canLaunchNewChat, chatGroupSessions, defaultWorkspaceProject, followProject, isNewChatGroupBusy, refreshSessions,
    releaseChatGroupLoop, resolveKnownProject, setActiveView, statusPushToast, t,
  ]);
  handleNewChatRef.current = handleNewChat;

  // "Ave 에게 고치기": a new chat in the memory's project (the current one for a global memory) whose composer names the
  // memory, with a card above it showing the memory. Nothing changes until the user sends; Ave then edits it with
  // memory_write {id}.
  const handleAskAveToFix = useCallback(async (memory: MemoryFixTarget & { projectRoot?: string; projectName?: string }) => {
    const project = memory.projectRoot
      ? resolveKnownProject(projectIdentityFromPayload({ projectRoot: memory.projectRoot, projectName: memory.projectName }))
      : activeProject ?? defaultWorkspaceProject;
    if (!project) return false;
    return handleNewChat(
      { projectRoot: project.projectRoot, projectName: project.projectName },
      {
        draft: t("memorySaveNotice.askAveToFixPrefill", { title: memory.title }),
        fixMemory: { id: memory.id, title: memory.title, content: memory.content },
      },
    );
  }, [resolveKnownProject, activeProject, defaultWorkspaceProject, handleNewChat, t]);

  // A draft prepared elsewhere (Doctor's migration) opens a new conversation the way New Chat does, with the draft in its
  // composer: refused, or at the pane ceiling, it changes nothing in the conversation on screen.
  useEffect(() => onNewChatDraft((draft) => { void handleNewChatRef.current?.(undefined, { draft }); }), []);

  /** Close a tab of a parked panel: its shell ends, its page goes. */
  const closeParkedPanelTab = useCallback((tab: { tabId: string; kind: "terminal" | "browser" }) => {
    forgetActiveSurface(tab.tabId);
    if (tab.kind !== "terminal") return;
    void api.terminal?.kill(tab.tabId);
    disposeLiveTerminal(tab.tabId);
  }, [api]);
  // Agent tab ops on a parked panel's page: select changes what it shows when it comes back; close closes it. Neither puts
  // anything on screen.
  useEffect(() => registerBrowserTabHost(api, {
    sessionId: () => null,
    hasTab: (tabId) => parkedPanelOwner(tabId) !== undefined,
    selectTab: (tabId) => { selectParkedTab(tabId, false); },
    closeTab: (tabId) => {
      const tab = removeParkedTab(tabId);
      if (tab) closeParkedPanelTab(tab);
    },
  }), [api, closeParkedPanelTab]);

  // Panel tabs no conversation owns (a pane that closed before showing one) become the user's own top-level surfaces in the
  // default project; before the project list loads they wait for it. A terminal keeps its directory, a page its address.
  useUnownedPanelTabs(defaultWorkspaceProject?.projectRoot, (tab, projectRoot) => {
    const url = tab.kind === "browser" ? getWebSurfaces().find((each) => each.tabId === tab.tabId)?.url ?? tab.url : null;
    mainSurfaces.adopt({ tabId: tab.tabId, kind: tab.kind, ordinal: tab.ordinal, url, cwd: tab.kind === "terminal" ? terminalCwd(tab.tabId) ?? tab.cwd : null, projectRoot });
  });

  // After a delete, from the sidebar or from outside: drop its drafts and restart the idle tile that held it.
  const handleDeletedSession = useCallback(async (sessionId: string, result: Awaited<ReturnType<typeof api.chatSessionDelete>>) => {
    if (!result.ok) {
      if (!result.canceled) statusPushToast({ severity: "error", message: conversationDeleteError(result.error, t) });
      return;
    }
    discardDeletedSessionDrafts(sessionId);
    // Its work panel closes with it, parked or parked later by the pane that showed it.
    endConversationPanel(sessionId, closeParkedPanelTab);
    if (!result.wasLoaded) return;
    // Restart the deleted conversation’s idle holder under its current project.
    const holder = tileHoldingSession(tileSessions, sessionId);
    const tile = holder ? chatGroupSessions.read(holder.chatGroupId) : undefined;
    if (!holder || !tile) return;
    const { projectRoot, projectName } = tile.currentSessionProject;
    const scoped = projectRoot ? { projectRoot, projectName } : undefined;
    const started = await tile.startNewChat(scoped, undefined, { repair: true });
    if (!started && scoped) await tile.startNewChat(undefined, undefined, { repair: true });
    if (holder.chatGroupId === chatGroupsRef.current.focusedId) setActiveView("home");
  }, [tileSessions, chatGroupSessions, setActiveView, statusPushToast, t, closeParkedPanelTab]);

  // Conversations deleted from outside (the app-control API): each window repairs what showed them.
  useEffect(() => api.onChatSessionsDeleted(({ sessions: deleted }) => {
    void (async () => {
      for (const { sessionId, wasLoaded } of deleted) {
        await handleDeletedSession(sessionId, { ok: true, wasLoaded }).catch((error: unknown) => {
          console.warn("[ave] deleted conversation could not be closed:", error);
        });
      }
    })();
  }), [api, handleDeletedSession]);

  // Refresh the conversation list after every row mutation.
  const conversationActions = useMemo<ConversationRowActions>(() => {
    const applyUpdate = async (
      payload: { sessionId: string; title?: string; archived?: boolean; unread?: boolean },
    ) => {
      const result = await api.chatSessionUpdate(payload);
      if (!result?.ok) {
        console.warn("[ave] conversation update failed:", result?.error);
        return;
      }
      await refreshSessions();
    };
    return {
      isArchived: (sessionId) => Boolean(sessionsById.get(sessionId)?.archivedAt),
      isUnread: (sessionId) => Boolean(sessionsById.get(sessionId)?.unreadSince),
      isResponding: (sessionId) => workingSessions.has(sessionId),
      onRename: (sessionId, title) => applyUpdate({ sessionId, title }),
      onSetArchived: (sessionId, archived) => applyUpdate({ sessionId, archived }),
      onSetUnread: (sessionId, unread) => applyUpdate({ sessionId, unread }),
      onShare: (sessionId) => handleExport("markdown", sessionId),
      onCopy: async (sessionId) => {
        const history = await api.chatSessionHistory(sessionId);
        const messages = history?.messages ?? [];
        if (messages.length === 0) return;
        const text = messages
          .map((message) => {
            const body = typeof message.content === "string"
              ? message.content
              : JSON.stringify(message.content);
            return `## ${message.role}\n\n${body}`;
          })
          .join("\n\n");
        await navigator.clipboard.writeText(text);
      },
      onImport: handleImportAndLoad,
      onDelete: async (sessionId) => {
        const result = await api.chatSessionDelete(sessionId);
        await handleDeletedSession(sessionId, result);
        if (result?.ok) await refreshSessions();
      },
      onDeleteMany: async (sessionIds) => {
        const result = await api.chatSessionDeleteMany(sessionIds);
        if (result.ok) {
          for (const entry of result.results) {
            if (entry.ok) await handleDeletedSession(entry.sessionId, entry).catch((error: unknown) => {
              console.warn("[ave] deleted conversation could not be closed:", error);
            });
          }
          await refreshSessions().catch((error: unknown) => console.warn("[ave] conversation list refresh failed:", error));
        }
        return result;
      },
    };
  }, [api, sessionsById, workingSessions, refreshSessions, handleExport, handleImportAndLoad, handleDeletedSession]);
  // Turns ending off screen mark their rows unread; viewing the conversation clears the mark.
  useTurnAttention({
    tiles: tileSessions,
    attention: {
      focusedChatGroupId: chatGroups.focusedId,
      conversationVisible:
        (chatGroups.contentById[chatGroups.focusedId]?.view ?? "home") === "home",
    },
    isUnread: conversationActions.isUnread,
    setUnread: conversationActions.onSetUnread,
    onTurnsEnded: () => refreshSessions(),
  });

  const projectActions = useMemo<ProjectRowActions>(() => ({
    isArchived: isProjectArchived,
    onSetArchived: toggleProjectArchived,
    label: projectLabel,
    onSetLabel: setProjectLabel,
  }), [isProjectArchived, toggleProjectArchived, projectLabel, setProjectLabel]);

  const toggleSlashPicker = useCallback(() => {
    if (activeView !== "home") {
      setActiveView("home");
      setSlashPickerOpen(true);
    } else {
      setSlashPickerOpen((prev) => !prev);
    }
  }, [activeView]);

  useAppBootstrap({
    api, refreshViews, refreshCards: async () => { await refreshCards(); }, checkApiKey,
    setActiveView, onOpenSettings,
    toggleSlashPicker,
  });
  usePluginLifecycleRefresh({ api, pluginCards, refreshViews, refreshCards });

  // Clear SlashPicker state off home so returning does not reopen a stale menu.
  useEffect(() => {
    if (activeView !== "home") setSlashPickerOpen(false);
  }, [activeView]);

  const commandActions = useMemo(
    () =>
      buildQuickActions({
        setActiveView: handleViewSelect,
        openSettings: onOpenSettings,
        handleNewChat: async () => { await handleNewChat(); },
        openNewSurface: (view) => showInstanceView(chatGroupsRef.current.focusedId, view, true),
        pluginViews,
        locale,
      }).concat(isRemoteMainWindow() ? [] : [{
        id: "reload-local-content",
        label: t("pluginStudio.reloadLocalContent"),
        run: async () => {
          const result = await api.pluginStudio.reloadLocalContent();
          if (!result.ok) statusPushToast({ severity: "error", message: t("pluginStudio.localContentFailed") });
          else if (result.value.some((source) => source.warning)) {
            statusPushToast({ severity: "warning", message: t("pluginStudio.checkLocalSources") });
          }
        },
      }, {
        id: "getting-started",
        label: withShortcutHint(t("gettingStarted.commandOpen"), "app.startTour", shortcutSettings),
        run: openGettingStarted,
      }], PANEL_COMMANDS.map((command) => ({
        id: command.id,
        label: withShortcutHint(t(command.labelKey), command.id, shortcutSettings),
        run: () => runPanelCommand(command.id),
      }))),
    [api, pluginViews, locale, handleNewChat, handleViewSelect, onOpenSettings, showInstanceView, runPanelCommand, t, shortcutSettings, statusPushToast, openGettingStarted],
  );

  const onNewChatForProject = useCallback((project: { projectRoot?: string; projectName?: string }) => {
    void handleNewChat(project);
  }, [handleNewChat]);
  /** The project chosen in the composer of an empty chat. */
  const onChooseChatProject = useCallback((project: { projectRoot?: string; projectName?: string }) => {
    void handleNewChat(project, undefined, true);
  }, [handleNewChat]);
  const handleMarketplaceAnnouncementDismiss = useCallback(
    (id: number) => {
      dismissMarketplaceAnnouncement(id).catch((err) => {
        console.error(
          "[marketplace-announcement] dismiss persistence failed",
          err,
        );
      });
    },
    [dismissMarketplaceAnnouncement],
  );
  /** Marketplace announcements may navigate through existing sinks, never write machine settings. */
  const handleMarketplaceAnnouncementAction = useCallback(
    (target: MarketplaceAnnouncementActionTarget) => {
      if (target.kind === "settings") {
        navigateToSettingsPath({ tab: target.settingsTab, section: target.settingsSection });
        return;
      }
      void api.openExternalUrl(target.url);
    },
    [navigateToSettingsPath, api],
  );

  /** Tiles share window-scoped dependencies through one environment object. */
  const chatGroupEnvironment = useMemo<ChatGroupEnvironment>(() => ({
    llmVendor, llmModel, llmContextWindow, llmInputLimit, autoCompactEnabled, llmRoutePricing, llmRouteModalities, llmImageTokenRoute, settingsLoaded,
    subscriptionRuntimeSelected, subscriptionRuntimePolicy,
    subscriptionImageAttachmentProvider, subscriptionFileAttachmentProvider,
    subscriptionUnavailableProvider, subscriptionPendingProvider,
    apiUsageProjectionAvailable,
    // Keep output controls disabled until the persisted runtime selection loads.
    chatReasoningAvailable: settingsLoaded && activeSubscriptionRuntime === null,
    effectiveLlmReady, chatReadyWithoutApiKey, activeChatModel, checkApiKey,
    // Estimate output cost from the route's effective limit.
    onOpenSettings,
    onOpenMemory: handleOpenMemory,
    onOpenRoutine: openRoutine,
    maxOutputTokens: llmOutputTokenLimit.effective,
    maxOutputTokensSource: llmOutputTokenLimit.effectiveSource,
    rolePresets, activePreset, activePresetId, setActivePresetId,
    enableThinkingChat, toggleThinking,
    processingDisplayLevel,
    busyEnterMode,
    refreshSessions, sessionsById, focusChatGroup,
    onReturnToConversation: (chatGroupId) => {
      chatGroups.setPaneContent(chatGroupId, { view: "home" });
      focusChatGroup(chatGroupId);
    },
    sideChatOpenRequest,
    isSessionStarred: (sessionId: string) => Boolean(isSessionStarred(sessionId)),
    handleToggleSessionStar,
    starredMessages, starredToggle,
    search: {
      searchOpen, searchQuery, searchCase, searchMatches, searchMatchSet,
      searchIdx, searchHighlight, searchChangeQuery, searchToggleCase,
      searchNext, searchPrev, searchCloseOverlay, searchToggleOverlay,
    },
    onExport: handleExport, onImport: handleImport,
    plugins: pluginEntries,
    onSelectPlugin: handleViewSelectWithDoctor,
    onOpenApprovalQueue: () => setRecentlyDeniedOpen(true),
    commandActions, slashPickerOpen, onSlashPickerOpenChange: setSlashPickerOpen,
    approvalSentenceInterceptSubmit: interceptApprovalSentence,
    activeProject: activeProject ?? defaultWorkspaceProject,
    workspaceProjects,
    projectName: projectDisplayName,
    onNewChatForProject: onChooseChatProject,
    onProjectError: handleProjectError,
    pendingAnswers,
  }), [
    llmVendor, llmModel, llmContextWindow, llmInputLimit, autoCompactEnabled, llmRoutePricing, llmRouteModalities, llmImageTokenRoute, settingsLoaded, subscriptionRuntimeSelected, subscriptionRuntimePolicy,
    subscriptionImageAttachmentProvider, subscriptionFileAttachmentProvider,
    subscriptionUnavailableProvider, subscriptionPendingProvider,
    apiUsageProjectionAvailable, activeSubscriptionRuntime,
    effectiveLlmReady, chatReadyWithoutApiKey, activeChatModel, checkApiKey, onOpenSettings, handleOpenMemory, openRoutine, llmOutputTokenLimit,
    rolePresets, activePreset, activePresetId, setActivePresetId,
    enableThinkingChat, toggleThinking, processingDisplayLevel, busyEnterMode, refreshSessions, focusChatGroup, sessionsById, chatGroups.setPaneContent,
    sideChatOpenRequest,
    isSessionStarred, handleToggleSessionStar, starredMessages, starredToggle,
    searchOpen, searchQuery, searchCase, searchMatches, searchMatchSet, searchIdx,
    searchHighlight, searchChangeQuery, searchToggleCase, searchNext, searchPrev,
    searchCloseOverlay, searchToggleOverlay,
    handleExport, handleImport, pluginEntries, handleViewSelectWithDoctor,
    commandActions, slashPickerOpen,
    interceptApprovalSentence,
    activeProject, defaultWorkspaceProject, workspaceProjects, projectDisplayName,
    onChooseChatProject, handleProjectError,
    pendingAnswers,
  ]);

  const paneChatRuntime = useMemo<SideChatRuntime>(() => ({
    hasApiKey: effectiveLlmReady, settingsLoaded, onOpenSettings, activeChatModel, onChooseModel: openModelPicker,
    subscriptionRuntimePolicy,
    subscriptionImageAttachmentProvider, subscriptionFileAttachmentProvider,
    subscriptionUnavailableProvider, subscriptionPendingProvider,
    llmVendor, llmModel, llmRouteModalities, llmImageTokenRoute, processingDisplayLevel, busyEnterMode,
    usageAvailable: apiUsageProjectionAvailable,
    llmContextWindow, llmInputLimit, autoCompactEnabled,
  }), [
    effectiveLlmReady, settingsLoaded, onOpenSettings, activeChatModel, openModelPicker, subscriptionRuntimePolicy,
    subscriptionImageAttachmentProvider, subscriptionFileAttachmentProvider,
    subscriptionUnavailableProvider, subscriptionPendingProvider,
    llmVendor, llmModel, llmRouteModalities, llmImageTokenRoute, processingDisplayLevel, busyEnterMode, apiUsageProjectionAvailable,
    llmContextWindow, llmInputLimit, autoCompactEnabled,
  ]);

  /** A maximized pane's restore control carries attention for requests parked in hidden panes. */
  const paneRestoreAttention = (paneId: string): boolean =>
    chatGroups.maximizedId === paneId && pendingAnswers.hiddenPaneIds.size > 0;

  /** Draw each pane's lane once, in its visible frame. Unowned host/plugin approvals follow focus without covering a
   * composer. */
  // A floating card sits above the conversation column. Stack its tile's notice in that same lane.
  const laneNewChatNotice = newChatNotice && (
    (newChatNotice.groupId === chatGroups.focusedId && laneApprovalHead !== null)
    || overlayQueue.some((item) => overlayCardTileForWindow(item).chatGroupId === newChatNotice.groupId)
  ) ? newChatNotice : null;
  const paneLane = (chatGroupId: string, showNewChatNotice = false): ReactNode => (
    <>
      {showNewChatNotice && laneNewChatNotice?.groupId === chatGroupId ? (
        <NoticeToast
          className={["pointer-events-auto", FLOATING_LANE_ITEM_WIDTH].join(" ")}
          toast={laneNewChatNotice.toast}
          onDismiss={(toast) => {
            dismissNewChatNotice(toast);
            chatGroupSessions.read(chatGroupId)?.composerTextarea?.()?.focus({ preventScroll: true });
          }}
          wrap
        />
      ) : null}
      {chatGroupId === chatGroups.focusedId && laneApprovalHead !== null ? (
        <ApprovalLaneCard
          queue={pendingAnswers.unattributed}
          conversationLabel={unattributedRequestLabel(laneApprovalHead, t)}
          {...laneConversationName}
          proposedChoice={
            approvalProposal?.requestId === laneApprovalHead.id ? approvalProposal.choice : null
          }
          onDecide={(choice, pattern, extras) => {
            void handleApprovalDecide(laneApprovalHead.id, choice, pattern, extras);
          }}
          onOpenPermanentDeny={handleOpenPermanentDeny}
          interactionLocked={exactDenyDraft?.requestId === laneApprovalHead.id}
          reviewerSuggestion={reviewerSuggestion}
        />
      ) : null}
      <OverlayCardRegion
        chatGroupId={chatGroupId}
        actionChatGroupId={chatGroupId}
        overlayCardTile={overlayCardTileForWindow}
        onPluginPrimaryAction={(id, actionChatGroupId) => {
          void handlePluginPrimaryAction(id, actionChatGroupId);
        }}
        onContinueInNewConversation={(id, actionChatGroupId) => {
          void handleContinueInNewConversation(id, actionChatGroupId);
        }}
        onAlertDismiss={handleAlertDismiss}
        onRoutineAcknowledge={handleRoutineAcknowledge}
        onProposalAnswer={(id, disposition, actionChatGroupId) => {
          void handleProposalAnswer(id, disposition, actionChatGroupId);
        }}
      />
    </>
  );

  /** Each routed pane renders its own view and returns to its own conversation. */
  const renderPaneRoute = (view: InlineViewKey, paneId: string, settle: ReactNode, paneShown: boolean): ReactNode => {
    // Closing a routed view reveals its conversation; toolbar history remains the sole owner of replay.
    const closePane = () => chatGroups.setPaneContent(paneId, PANE_HOME);
    /** Label the control for the dismissed view because the pane itself remains open. */
    const routedCloseLabel = (title: string) => t("pane.closeView", { view: title });
    const pluginPane = pluginPaneFor(view);
    /** Routed views retain the conversation tile's focus, split and maximize controls; close returns to the conversation. */
    const asTile = {
      focused: chatGroups.focusedId === paneId,
      amongSeveral: chatGroups.showsSeveral,
      onFocus: () => chatGroups.focus(paneId),
      lane: paneLane(paneId),
      // Routed frames retain the conversation's pending-answer cards in their settle slot.
      settle,
      restoreAttention: paneRestoreAttention(paneId),
      onSurfaceDrop: (payload: SurfaceDragPayload, target: DropTarget) => handleSurfaceDrop(paneId, payload, target),
      ...(chatGroups.canSplit ? {
        canSplit: true,
        onSplit: (axis: PaneSplitAxis) => chatGroups.split(paneId, axis),
        splitFits: (axis: PaneSplitAxis) => chatGroups.splitFits(
          paneId, axis, measuredCanvasSize(chatGroupCanvasRef.current),
        ),
      } : {}),
      ...(chatGroups.canMaximize ? {
        maximized: chatGroups.maximizedId === paneId,
        onToggleMaximize: () => chatGroups.toggleMaximize(paneId),
      } : {}),
    };
    /** The cell owns tile insets; data-view distinguishes simultaneous routed pane shells. */
    const paneShell = (view: InlineViewKey, frame: ReactNode) => (
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        data-testid={TEST_IDS.mainPaneShell}
        data-view={view}
      >
        {frame}
      </div>
    );

    /** Apply body margins once: page for column content, none for views such as Settings that own full-height regions. */
    const viewPane = (
      view: PaneViewKey,
      body: ReactNode,
      bodyInset: "none" | "page" = "page",
    ) => {
      const PaneIcon = BUILTIN_VIEW_ICONS[view];
      const title = t(BUILTIN_LABEL_KEYS[view]);
      return paneShell(view, (
        <PaneFrame
          title={title}
          icon={<PaneIcon className="h-4 w-4" />}
          bodyInset={bodyInset}
          onClose={closePane}
          closeLabel={routedCloseLabel(title)}
          {...asTile}
        >
          {body}
        </PaneFrame>
      ));
    };

    if (view === "memory") {
      const MemoryMapView = hostPlatform() === "win32" ? MemoryViewWin32 : MemoryView;
      return viewPane("memory", (
        <>
        <GuideShownMark milestone="knowledge-view" shown={paneShown} />
        <GuideCue lesson="memory-v1" shown={paneShown && chatGroups.focusedId === paneId} surfaceKey={`memory:${paneId}`} />
        <MemoryMapView
          onOpenEmbeddingSettings={() => navigateToSettingsPath({ tab: "agent-setup", section: "memory-embeddings" })}
          api={api}
          project={activeProject ?? defaultWorkspaceProject}
          defaultProject={defaultWorkspaceProject}
          initialQuery={memoryPanelQuery}
          onStartConversation={() => handleNewChat()}
          onAskAveToFix={handleAskAveToFix}
          onOpenSession={async (sessionId, messageId) => {
            const loaded = await handleLoadSessionAndRefresh(sessionId);
            if (loaded !== false) {
              setMemoryMessageReveal(messageId ? { sessionId, messageId, nonce: ++memoryMessageRevealNonce.current } : null);
              closePane();
            }
            return loaded;
          }}
        />
        </>
      ));
    }

    if (view === "insights" || view === "starred") {
      return viewPane(view, (
        <StarredView
          api={api}
          starred={starred}
          sessions={sessions}
          workspaceProjects={workspaceProjects}
          currentSessionId={currentSessionId}
          refreshStarred={refreshStarred}
          onJumpToSession={handleLoadSessionAndRefresh}
          onActivateHome={closePane}
        />
      ));
    }

    if (view === "routines") {
      return viewPane("routines", (
        <SchedulePanel
          api={api}
          project={activeProject ?? defaultWorkspaceProject}
          focusRoutineId={routineFocusId}
          onFocusConsumed={() => setRoutineFocusId(null)}
          onOpenSession={(sessionId) => {
            void (async () => {
              const loaded = await handleLoadSessionAndRefresh(sessionId);
              if (loaded !== false) closePane();
            })();
          }}
        />
      ));
    }

    if (view === "settings") {
      // Settings owns its two-region layout, so the frame adds no inset.
      const target = paneShown && paneId === chatGroups.focusedId && settingsSectionTarget?.tab === settingsTab
        ? settingsSectionTarget
        : null;
      return viewPane("settings", (
        <SettingsInlineView
          api={api}
          initialTab={settingsTab}
          sectionTarget={target?.section}
          pluginTarget={pluginSettingsRequest}
          onPluginTargetApplied={clearPluginSettingsRequest}
          requireSectionVisibility={target?.onVisible !== undefined}
          onSectionApplied={handleSettingsSectionApplied}
          onSaved={handleInlineSettingsSaved}
          onTabChange={setSettingsTab}
          exactDenyDraft={exactDenyDraft ?? null}
          onExactDenySaved={handleExactDenySaved ?? (() => undefined)}
          onDiscardExactDeny={() => setExactDenyDraft(null)}
          presenceKey={settingsPresenceKey(paneId)}
        />
      ), "none");
    }

    if (view === "project-home") {
      const homeSelection = projectSelection.selection;
      return viewPane("project-home", (
        <HomeDashboard
          api={api}
          scope={homeSelection?.kind === "all" ? { kind: "all" } : activeProject ? { kind: "root", project: activeProject } : undefined}
          project={activeProject}
          projects={workspaceProjects}
          projectName={projectDisplayName}
          surfaces={mainSurfaces.surfaces.map((surface) => ({
            tabId: surface.tabId,
            projectRoot: surface.projectRoot,
            label: `${t(BUILTIN_LABEL_KEYS[surface.kind === "terminal" ? "terminal" : "web"])} ${surface.ordinal}`,
          }))}
          onOpenSurface={(tabId) => { openWorkspaceSurface(tabId); }}
          onOpenView={handleViewSelect}
          onNewChat={() => { void handleNewChat(); }}
          onNewWorkItem={() => requestWorkBoard({ kind: "create" })}
          approvalsProject={activeProject ?? defaultWorkspaceProject}
          approvalActions={homeApprovalActions}
          onOpenApproval={(key, projectRoot) => openWorkApprovals({ key, projectRoot })}
          sessions={sessions}
          sessionsLoaded={sessionsLoaded}
          sessionsLoadFailed={sessionsLoadFailed}
          onOpenSession={(sessionId) => {
            void (async () => {
              const loaded = await handleLoadSessionAndRefresh(sessionId);
              if (loaded !== false) closePane();
            })();
          }}
          onStartChat={(text) => handleNewChat(undefined, { draft: text })}
          onContinueChat={(sessionId, draft) => {
            void (async () => {
              const loaded = await handleLoadSessionAndRefresh(sessionId);
              if (loaded === false) {
                setPendingComposerText(null);
                return;
              }
              setPendingComposerText(pendingComposerOffer(sessionId, draft, tileSessionsRef.current));
              closePane();
            })();
          }}
          onOpenRoutine={openRoutine}
          onOpenSchedule={() => handleViewSelect("routines")}
          onOpenWorkItem={openWorkBoardItem}
          homeSeenAt={projectSelection.homeSeenAt}
          recordHomeSeen={projectSelection.recordHomeSeen}
          homeSeenUnreadable={projectSelection.homeSeenUnreadable}
        />
      ));
    }

    if (view === "work-board") {
      return viewPane("work-board", (
        <>
        <GuideShownMark milestone="knowledge-view" shown={paneShown} />
        <GuideCue lesson="work-board-v1" shown={paneShown && chatGroups.focusedId === paneId} surfaceKey={`work-board:${paneId}`} />
        <WorkBoardPanel
          api={api}
          project={activeProject ?? defaultWorkspaceProject}
          projects={workspaceProjects}
          allProjects={projectSelection.selection?.kind === "all"}
          onOpenProject={openBoardProject}
          onOpenApproval={(key, projectRoot) => openWorkApprovals({ key, projectRoot })}
          focusItemId={workBoardFocusItemId}
          onFocusConsumed={() => setWorkBoardFocusItemId(null)}
          request={workBoardRequest}
          onRequestConsumed={() => setWorkBoardRequest(null)}
          approvalFocusKey={workApprovalFocusKey}
          onApprovalFocusConsumed={() => setWorkApprovalFocusKey(null)}
          approvalShowAll={workApprovalShowAll}
          onApprovalShowAllConsumed={() => setWorkApprovalShowAll(false)}
          onOpenRoutine={openRoutine}
          onOpenSchedule={() => handleViewSelect("routines")}
          onOpenSession={(sessionId) => {
            void (async () => {
              const loaded = await handleLoadSessionAndRefresh(sessionId);
              if (loaded !== false) closePane();
            })();
          }}
        />
        </>
      ));
    }

    if (view === "folder") {
      const surfaceId = chatGroups.contentById[paneId]?.surface;
      const surface = mainSurfaces.surfaces.find((each) => each.tabId === surfaceId && each.kind === "folder");
      if (!surface) {
        return viewPane(view, (
          <p className="text-body-sm text-muted-foreground" data-testid="surface-pane-gone">{t("mainPanels.surfaceGone")}</p>
        ));
      }
      const projectRoot = surface.projectRoot;
      const title = t(BUILTIN_LABEL_KEYS.folder);
      const FolderIcon = BUILTIN_VIEW_ICONS.folder;
      // Closing the folder view ends it and returns the pane to its conversation.
      const closeSurface = () => {
        closePane();
        mainSurfaces.close(surface.tabId);
      };
      // The empty-folder action opens a terminal there, beside the folder view when the canvas has room.
      const openTerminalAt = (dir: string) => {
        const terminal = mainSurfaces.create("terminal", { cwd: dir, projectRoot });
        const location: ViewLocation = { view: "terminal", surface: terminal.tabId };
        const beside = chatGroups.canSplit && chatGroups.splitFits(paneId, "row", measuredCanvasSize(chatGroupCanvasRef.current))
          ? chatGroups.placeOnEdge(paneId, "right", location) : null;
        if (beside === null) chatGroups.setPaneContent(paneId, location);
      };
      // Case 25 through the conversation's own side chat: a conversation opens beside the folder view when the canvas has
      // room, otherwise in this pane, and its side chat receives the path. No side chat is bound to the folder surface.
      const openSideChatAbout = (path: string) => {
        const beside = chatGroups.canSplit && chatGroups.splitFits(paneId, "row", measuredCanvasSize(chatGroupCanvasRef.current))
          ? chatGroups.placeOnEdge(paneId, "right", { view: "home" }) : null;
        const chatGroupId = beside ?? paneId;
        if (beside === null) chatGroups.setPaneContent(paneId, { view: "home" });
        focusChatGroup(chatGroupId);
        setSideChatOpenRequest({ chatGroupId, attachText: `\`${path}\``, nonce: ++sideChatRequestNonce.current });
      };
      return paneShell(view, (
        <PaneFrame
          title={title}
          icon={<FolderIcon className="h-4 w-4" />}
          bodyInset="none"
          onClose={closeSurface}
          closeLabel={routedCloseLabel(title)}
          {...asTile}
        >
          <FolderView
            key={surface.tabId}
            projectRoot={projectRoot}
            onOpenTerminal={openTerminalAt}
            onAttachText={(text) => attachToComposer(text, { focusedGroupId: chatGroups.focusedId })}
            onOpenSideChat={openSideChatAbout}
            initialLocation={surface.folder}
            onLocationChange={(location) => mainSurfaces.setFolderLocation(surface.tabId, location)}
          />
        </PaneFrame>
      ));
    }

    if (view === "terminal" || view === "web") {
      const surfaceId = chatGroups.contentById[paneId]?.surface;
      const surface = mainSurfaces.surfaces.filter(isToolMainSurface).find((each) => each.tabId === surfaceId);
      if (!surface) {
        // Report a missing surface and offer navigation away.
        return viewPane(view, (
          <p className="text-body-sm text-muted-foreground" data-testid="surface-pane-gone">{t("mainPanels.surfaceGone")}</p>
        ));
      }
      const name = `${t(BUILTIN_LABEL_KEYS[view])} ${surface.ordinal}`;
      // Closing a terminal/web surface ends it and returns the pane to its conversation.
      const closeSurface = () => closeMainSurface(surface.tabId);
      return paneShell(view, (
        <>
        <GuideShownMark milestone="tool-tab" shown={paneShown} />
        {/* The pane the user is working in, not every pane that shows a terminal or page. */}
        <GuideCue lesson={view === "terminal" ? "terminal-tab-v1" : "browser-tab-v1"}
          shown={paneShown && chatGroups.focusedId === paneId} surfaceKey={surface.tabId} />
        <SurfacePane
          api={api}
          surface={surface}
          paneId={paneId}
          tileShown={paneShown}
          frame={{
            ...asTile,
            onClose: closeSurface,
            closeLabel: routedCloseLabel(name),
            dragSurface: { tabId: surface.tabId, kind: surface.kind, from: { pane: paneId } },
          }}
          chatRuntime={paneChatRuntime}
          chatOpen={paneChatOpenTabIds.has(surface.tabId)}
          onChatOpenChange={(open) => setPaneChatOpen(surface.tabId, open)}
          onSessionsChanged={refreshSessions}
          onNavigate={mainSurfaces.setUrl}
          // Main-terminal blocks attach to the last composer the user typed in, else to this pane's own open chat.
          onAttachText={(text) => attachToComposer(text, { focusedGroupId: chatGroups.focusedId, ownChatGroup: surfacePaneChatGroup(paneId) })}
          // A link the user modifier-clicks in the terminal opens as a new page beside it when the canvas has room, else in its place.
          onOpenLink={(url) => {
            if (viewRefusedFromAfar("web")) return;
            const page = mainSurfaces.create("browser", { url, projectRoot: surface.projectRoot });
            const location: ViewLocation = { view: "web", surface: page.tabId };
            const beside = chatGroups.canSplit && chatGroups.splitFits(paneId, "row", measuredCanvasSize(chatGroupCanvasRef.current))
              ? chatGroups.placeOnEdge(paneId, "right", location) : null;
            if (beside === null) chatGroups.setPaneContent(paneId, location);
          }}
        />
        </>
      ));
    }

    // Keep conversation tiles mounted across navigation so running turns retain their stream subscriptions.
    if (view === "home") return null;

    // The exhaustive built-in narrowing makes an omitted built-in route a compile error before treating the key as a plugin.
    const pluginKey: PluginViewKey = view;
    void pluginKey;
    /** Plugin labels come from manifests; unmount hidden plugin guests to release their renderer and partition, accepting
     * reload on return. */
    const PluginPaneIcon = pluginIconFor({
      icon: pluginPane.view?.icon,
      iconText: pluginPane.view?.iconText,
    });
    const pluginTitle = pluginPane.view
      ? getPluginViewLabel(pluginPane.view, locale)
      : t("be_pluginUiHost.pluginUiTitle");
    return paneShell(view, (
      <PaneFrame
        title={pluginTitle}
        description={(pluginPane.view && getPluginViewDescription(pluginPane.view.extension, locale))
          ?? t("be_pluginUiHost.pluginUiLoadingDesc")}
        icon={(
          <Suspense fallback={<span className="h-4 w-4" />}>
            <PluginPaneIcon className="h-4 w-4" />
          </Suspense>
        )}
        onClose={closePane}
        closeLabel={routedCloseLabel(pluginTitle)}
        {...asTile}
      >
        <McpAppPanelContent
          key={`${pluginPane.view?.pluginId}:${pluginPane.view?.runtimeRevision}`}
          view={pluginPane.view ?? null}
          authStatus={pluginAuthStatuses.get(pluginPane.view?.pluginId ?? "")}
          preparing={pluginPane.preparing}
          authError={pluginPane.authError ?? null}
        />
      </PaneFrame>
    ));
  };

  return (
    <ErrorBoundary fallback={t("app.appErrorFallback")}>
      <ThemeProvider api={api}>
        <TooltipProvider>
          <NotificationHistoryContext.Provider value={notificationHistory}>
          <WorkflowProjects.Provider value={projectListFailed ? [] : workspaceProjects}>
          <OwnComputerRequestNotice api={api} onOpen={openOwnComputers} />
          <IdleMemoryNotice visible={idleMemoryNoticeVisible && !isRemoteMainWindow()} dueSoonReminderOn={dueSoonReminderOn} onSeen={handleIdleMemoryNoticeSeen}
            {...(idleMemoryNoticeUndelivered ? { onDelivered: handleIdleMemoryNoticeDelivered } : {})}
            onOpenSettings={openIdleMemorySettings} onOpenMemory={openMemoryView} />
          <ReleaseNotice scenarioId={onboarding.releaseNotice} onOpen={openReleaseNotes} onDismiss={markReleaseSeen} />
          <ProxyWidenedNotice />
          <CrashNotice />
          <GettingStartedContext.Provider value={gettingStarted}>
          <ApprovalHelpContext.Provider value={onboarding.educationReady && onboarding.tourState?.tipsEnabled && !onboarding.guideRequest
            ? onboarding.autoTip : null}>
          {/* IMPORTANT (render-order coupling): OverlayContextProvider MUST stay
              INSIDE this stack. It populates `addFireRef.current` DURING ITS
              RENDER (a synchronous assignment, before any effects fire), so the
              routine/overlay IPC subscriptions that App owns can call addFire()
              from outside the React tree. Hoisting it out — or mounting it below
              its consumers — would leave that ref null when the first IPC event
              lands. See src/ui/renderer/context/OverlayContext.tsx. */}
          <PaneChatNavigationProvider value={paneChatNavigation}>
          <ApprovalSurfaceProvider value={approvalSurface}>
          <OverlayContextProvider
            onOpenSession={handleOpenRoutineSession}
            addFireRef={addFireRef}
            dismissRef={dismissRef}
            runningRoutines={runningRoutines}
            onQueueChange={setOverlayQueue}
          >
            {/* `relative` makes THIS full-height shell column the positioning
                context for the floating-card Sidebar, which starts one band down
                (`--shell-card-top`) on the tiles' top line. */}
            <div ref={setShellElement} data-testid={TEST_IDS.appShell} data-sidebar-state={sidebarState} data-welcome-startup-settled={onboarding.welcomeStartupSettled} data-welcome-start-count={onboarding.welcomeStartCount} data-welcome-gate-evaluated-seq={onboarding.welcomeGateEvaluatedSeq ?? undefined} className="relative grid h-screen min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[var(--shell-canvas-top)_minmax(0,1fr)] overflow-hidden">
              {/* Single top band — window controls + the app toolbar cluster live
                  together here. The toolbar content is passed as children so it
                  renders IN the band (no separate toolbar row below it). */}
              {/* The band's path names what is open, so it lines up with that
                  thing's own title one row below — NOT with the sidebar card's
                  edge. `CONTENT_TITLE_INSET` is the distance from the card to
                  where a title starts: the gutter between the card and the
                  content, plus the content surface's own leading padding.
                  Collapsed, the card retracts but its cluster strip stays bare
                  on this band, so the path clears THAT strip instead.
                  Overlaying on a narrow window, the band is not pushed
                  either: it keeps the collapsed lead and the card floats
                  over the path the way it floats over the tile. */}
              <CustomTitleBar
                keepVisibleInFullscreen
                leadClearance={sidebarHidden ? 0 : sidebarCollapsed || sidebarOverlay ? RAIL_BAND_LEAD : COLLAPSED_RAIL_RESERVE + sidebarWidth + CONTENT_TITLE_INSET}
              >
                {/* With the list folded, the button that unfolds it is the band's first control (case 21). */}
                {sidebarCollapsed && (
                  <Button
                    data-testid="sidebar-collapse-toggle"
                    variant="ghost"
                    size="icon"
                    className="relative h-(--chrome-icon-button) w-(--chrome-icon-button) shrink-0"
                    title={t("mainToolbar.expandSidebar")}
                    aria-label={sidebarAnswerPending ? `${t("mainToolbar.expandSidebar")} · ${t("pendingAnswerDot.label")}` : t("mainToolbar.expandSidebar")}
                    aria-pressed={false}
                    onClick={() => setSidebarState("expanded")}
                    style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
                  >
                    <PanelLeftOpen className="h-4 w-4" />
                    {sidebarAnswerPending ? <PendingAnswerDot testId="sidebar-collapse-toggle-pending-answer" /> : null}
                  </Button>
                )}
                {sidebarHidden && (
                  <Button
                    data-testid="sidebar-show"
                    variant="ghost"
                    size="icon"
                    className="relative h-(--chrome-icon-button) w-(--chrome-icon-button) shrink-0"
                    title={t("mainToolbar.showSidebar")}
                    aria-label={sidebarAnswerPending ? `${t("mainToolbar.showSidebar")} · ${t("pendingAnswerDot.label")}` : t("mainToolbar.showSidebar")}
                    onClick={showSidebar}
                    style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
                  >
                    <PanelLeftOpen className="h-4 w-4" />
                    {sidebarAnswerPending ? <PendingAnswerDot testId="sidebar-show-pending-answer" /> : null}
                  </Button>
                )}
                <MainToolbar
                  api={api}
                  notificationHistory={notificationHistory}
                  onOpenNotification={handleStatusToastClick}
                  viewNav={viewNav}
                  streaming={streaming}
                  hasApiKey={effectiveLlmReady}
                  onOpenDevTools={() => setDevToolsOpen((v) => !v)}
                  appUpdateState={appUpdate.state}
                  appUpdateInFlight={appUpdate.inFlight}
                  onDownloadAppUpdate={appUpdate.download}
                  onInstallAppUpdate={appUpdate.install}
                  onSkipAppUpdate={appUpdate.skip}
                  pluginUpdates={{
                    updates: marketplaceUpdates,
                    onSkip: skipMarketplaceUpdates,
                    onReview: reviewMarketplaceUpdates,
                  }}
                  bootstrapStatus={{
                    status: bootstrapStatus,
                    onDismiss: dismissBootstrapStatus,
                    onRetry: () => void retryBootstrap(),
                    onOpenPermissions: (section) => navigateToSettingsPath({ tab: "permissions", ...(section ? { section } : {}) }),
                  }}
                  {...(isRemoteMainWindow() ? {} : { workApprovals: {
                    api,
                    projectRoot: (activeProject ?? defaultWorkspaceProject)?.projectRoot,
                    onOpenItem: (key, projectRoot) => openWorkApprovals({ key, projectRoot }),
                    onOpenAll: () => openWorkApprovals("all"),
                  } })}
                />
              </CustomTitleBar>
              {/* The floating-card Sidebar is anchored against the full-height shell
                  column above (NOT this content row) so its `top-0` spans up into the
                  band. The content `<main>` carries left padding equal to the card
                  width + insets so the rail never occludes the canvas. */}
              {!sidebarHidden && <Sidebar
                activeView={activeView}
                onSelect={handleViewSelectWithDoctor}
                onSelectInNewPane={chatGroups.isSingleTile ? undefined : openViewInNewPane}
                pluginViews={pluginViews}
                failedPluginCards={failedPluginCards}
                inactivePluginCards={inactivePluginCards}
                pluginAuthStatuses={pluginAuthStatuses}
                sessions={sessions}
                sessionsLoaded={sessionsLoaded}
                hiddenRoots={hiddenRoots}
                hasArchived={hasArchived}
                visibleSurfaceIds={visibleSurfaceIds}
                onSessionListOptionsChange={configureSessions}
                pinnedSessionIds={pinnedSessionIds}
                currentSessionId={currentSessionId}
                onLoadSession={async (sessionId) => {
                  const loaded = await handleLoadSessionAndRefresh(sessionId);
                  if (loaded !== false) setActiveView("home");
                  return loaded;
                }}
                onOpenWorkBoardItem={openWorkBoardItem}
                activeSubAgentSessionId={openSubAgentSession?.id}
                onOpenSubAgent={setOpenSubAgentSession}
                onOpenPaneChat={openPaneChat}
                onOpenSideChat={(sideChatSessionId, originSessionId) =>
                  void openSideChat(sideChatSessionId, originSessionId)}
                pendingAnswerSessionIds={pendingAnswerSessionIds}
                openSessionIds={openSessionIds}
                suggestionsPendingCount={suggestionsPendingCount}
                queueCounts={queueCounts}
                pluginRequestPending={pendingAnswers.unattributed.length > 0}
                hasApiKey={effectiveLlmReady}
                subscriptionUnavailable={subscriptionUnavailableProvider !== undefined}
                subscriptionPending={subscriptionPendingProvider !== undefined}
                subscriptionRuntimePolicy={subscriptionRuntimePolicy}
                modelConfigured={chatModelConfigured}
                onOpenSettings={() => onOpenSettings()}
                gettingStartedEntry={(
                  <GettingStartedRailButton
                    state={onboarding.tourState}
                    current={activeView === "settings" && settingsTab === "getting-started"}
                    onOpen={openGettingStarted}
                  />
                )}
                projectSelection={projectSelection.selection}
                selectedProject={activeProject}
                recentProjectRoots={projectSelection.recentProjectRoots}
                projectName={projectDisplayName}
                onSelectProjectRoot={switchToProject}
                onSelectAllProjects={projectSelection.selectAll}
                onProjectAdded={handleProjectAdded}
                onLaunch={launchInProject}
                canLaunchNewChat={canLaunchNewChat}
                projectListUnavailable={projectListFailed}
                onNewChatForProject={onNewChatForProject}
                onRefreshProjects={refreshWorkspaceProjects}
                onProjectError={handleProjectError}
                onRemoveProject={requestRemoveProject}
                projects={workspaceProjects}
                collapsed={sidebarCollapsed}
                restoring={sidebarRestoring}
                overlay={sidebarOverlay}
                onToggleCollapse={() => setSidebarState(sidebarCollapsed ? "expanded" : "rail")}
                width={sidebarWidth}
                maxWidth={sidebarOverlay ? Math.max(0, shellWidth - COLLAPSED_RAIL_RESERVE - SHELL_GUTTER) : undefined}
                onWidthChange={setSidebarWidth}
                onWidthCommit={commitSidebarWidth}
                onOpenUnifiedSearch={() => { searchOpenOverlay(); }}
                conversationActions={conversationActions}
                projectActions={projectActions}
                mainSurfaces={mainSurfaces.surfaces}
                browserTabs={api.browserTabs}
                chatGroupIds={leafIds(chatGroups.tree)}
                onOpenSurface={openWorkspaceSurface}
                isSurfaceVisible={(tabId) => focusedSurface
                  ? focusedSurface === tabId
                  : activeView === "home" && getSideTabsSink(chatGroups.focusedId)?.visibleTabId?.() === tabId}
                isSessionStarred={isSessionStarred}
                onToggleSessionStar={handleToggleSessionStar}
                isProjectPinned={isProjectPinned}
                onToggleProjectPin={toggleProjectPin}
                isProjectExpanded={projectSelection.isProjectExpanded}
                onSetProjectExpanded={projectSelection.setProjectExpanded}
                onOpenSessionBeside={openSessionBeside}
                onOpenSurfaceBeside={openSurfaceBeside}
                onCloseSurface={closeMainSurface}
                onMoveSurface={moveSurfaceToProject}
              />}
              <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
                <main
                  data-sidebar-overlay={sidebarOverlay ? "true" : undefined}
                  className={`ave-glass-clear relative flex min-h-0 min-w-0 flex-1 flex-col bg-canvas ${
                    !sidebarHidden && (sidebarCollapsed || sidebarOverlay) ? "pl-(--shell-content-lead)" : ""
                  }`}
                  // Overlay navigation retains the collapsed reserve without shrinking the canvas.
                  style={sidebarHidden ? { paddingLeft: 0 } : sidebarCollapsed || sidebarOverlay ? undefined : { paddingLeft: `calc(${COLLAPSED_RAIL_RESERVE + sidebarWidth}px + var(--shell-card-half-gap))` }}
                >
                  {/* Persistent banners reserve space and also register in the notification centre. */}
                  <div
                    className="shrink-0 px-(--chrome-gap)"
                    data-testid="window-notice-strip"
                  >
                    <div className="flex flex-col gap-2 pt-2 [&:not(:has(>*))]:hidden [&>*]:m-0" data-testid="window-notice-banners">
                      <RetiredProviderNotice
                        retiredProvider={subscriptionRuntimeSelected ? null : retiredLlmProvider}
                        onChooseProvider={() => onOpenSettings("llm")}
                      />
                      <DeprecatedModelNotice
                        deprecation={subscriptionRuntimeSelected ? null : deprecatedLlmModel}
                        onChooseModel={() => onOpenSettings("llm")}
                        onDismiss={() => {
                          void dismissDeprecatedLlmModel().catch(() => {
                            statusPushToast({ severity: "error", message: t("useSettingsOrchestration.saveFailed") });
                          });
                        }}
                      />
                      <MarketplaceAnnouncementBanner
                        announcements={marketplaceAnnouncements}
                        onDismiss={handleMarketplaceAnnouncementDismiss}
                        onAction={handleMarketplaceAnnouncementAction}
                      />
                    </div>
                    <NoticeLiveRegion toast={statusLatestPolite} errorToast={statusLatestError} />
                  </div>
                  <DevToolsPanel
                    api={api}
                    open={devToolsOpen}
                    onClose={() => setDevToolsOpen(false)}
                    labelsOn={devLabelsOn}
                    onToggleLabels={() => setDevLabelsOn((v) => !v)}
                  />
                  {devLabelsOn && <DevComponentLabels />}
                  <HoldWhileClosing>{removeProject.prompt && (
                    <RemoveProjectDialog
                      prompt={removeProject.prompt}
                      projectName={projectDisplayName(removeProject.prompt.project)}
                      onConfirm={() => void removeProject.confirm()}
                      onCancel={removeProject.cancel}
                    />
                  )}</HoldWhileClosing>
                  {searchOpen && (
                    <UnifiedSearchPanel
                      api={api}
                      open={searchOpen}
                      query={searchQuery}
                      caseSensitive={searchCase}
                      entries={searchEntries as ChatEntry[]}
                      conversationMatches={searchMatches}
                      toolExcerpts={searchExcerpts}
                      currentConversationMatch={searchIdx}
                      sessions={sessions}
                      project={activeProject ?? defaultWorkspaceProject}
                      starred={starred}
                      onChangeQuery={searchChangeQuery}
                      onToggleCase={searchToggleCase}
                      extended={searchExtended}
                      onToggleExtended={toggleSearchExtended}
                      progress={searchProgress}
                      onNextConversationMatch={searchNext}
                      onPrevConversationMatch={searchPrev}
                      onJumpToConversationMatch={(matchIndex) => {
                        setActiveView("home");
                        searchJumpToMatch(matchIndex);
                      }}
                      onOpen={searchOpenOverlay}
                      onClose={searchCloseOverlay}
                      onLoadSession={async (sessionId, starRank) => {
                        const loaded = await handleLoadSessionAndRefresh(sessionId);
                        if (loaded !== false) {
                          setActiveView("home");
                          if (starRank !== undefined) setMemoryMessageReveal({ sessionId, starRank, nonce: ++memoryMessageRevealNonce.current });
                        }
                        return loaded;
                      }}
                      onOpenMemoryView={() => {
                        setActiveView("memory");
                        searchCloseOverlay();
                      }}
                      onOpenRoutinesView={() => {
                        setActiveView("routines");
                        searchCloseOverlay();
                      }}
                    />
                  )}

                  {/* Routed content and route-independent foreground surfaces share a
                      content-box positioning context. Floating surfaces can anchor to
                      this canvas without ignoring <main>'s sidebar padding or taking
                      flex space away from the active route. */}
                  <div
                    className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                    data-testid={TEST_IDS.routeCanvas}
                  >
                    <OnboardingEducation onboarding={onboarding} onOpenDestination={openGuideDestination} />
                    <AgentBrowserPipLayer api={api} onOpen={focusObservedBrowser} />
                    {/* Inner ErrorBoundary scoped to the routed main content so a
                        single failing plugin (e.g. stale manifest schema mismatch —
                        issue #736) does NOT bring down MainToolbar / Settings page /
                        Marketplace tab. The user must remain able to update /
                        uninstall the broken plugin via Settings, otherwise they are
                        locked out and the only recovery is manually rm-ing
                        ~/.ave/plugins/<id>/.
                        onReset: refresh plugin state then re-render — for transient
                        throws this avoids the deterministic reload-into-same-crash
                        loop where the bad data is reloaded with the page. */}
                    <ErrorBoundary
                      boundaryName="main-content"
                      fallback={t("app.mainContentErrorFallback")}
                      onReset={() => {
                        void refreshViews();
                        void refreshCards();
                        setActiveView("home");
                      }}
                    >
                      {/* The panes. Every one of them, whatever it is showing:
                          a routed view is drawn INSIDE the pane that holds it,
                          so it takes that pane's box on the canvas and leaves
                          its neighbours alone.

                          The conversations under them stay mounted. A tile
                          subscribes to its group's stream when it mounts, so
                          swapping it out to render Settings would drop the
                          frames of a turn still in flight — and take the
                          composer draft and scroll position with it.

                          `data-visible` answers "is a conversation on screen":
                          with one pane it is the old `activeView === "home"`,
                          and with several it is true while any of them still
                          draws its conversation. Nothing in the window reads
                          it — the cards a pane holds are the pane's own — it
                          is the observable the route tests assert against
                          when they check that a gate still reaches the user
                          after the route has left the chat surface. `contents`
                          keeps the wrapper out of the layout entirely, so the
                          flex chain reads exactly as it does when this is the
                          only child. */}
                      <SurfaceMovesContext.Provider value={surfaceMoves}>
                      <div
                        data-testid="chat-surface"
                        data-visible={chatGroups.groups.some((group) => !group.hidden
                          && (chatGroups.contentById[group.id]?.view ?? "home") === "home") ? "true" : "false"}
                        className="contents"
                      >
                        <PageShell
                              padded={false}
                              maxWidth="none"
                              contentClassName="flex min-h-0 min-w-0 flex-1 flex-col"
                              data-testid="main-pane-shell"
                            >
                              <>
                                {/* The away surfaces for an MCP-app card that left its home
                                    mount — one singleton each (each renders nothing while no
                                    card occupies its slot). Mounted once here rather than
                                    per-transcript-card, matching the slots' own
                                    single-occupant design. */}
                                <McpAppPipPanel />
                                <McpAppFullscreenPanel />
                                {/* Tiles are positioned from the split tree's boxes rather
                                    than nested flex containers, so a tile's rectangle is
                                    one number that the layout, a drag hit-test, and a
                                    measurement in a test all read the same way. */}
                                <div className={`min-h-0 min-w-0 flex-1 pb-(--shell-pane-inset) pr-(--shell-pane-inset) pt-0 ${sidebarHidden ? "pl-(--shell-pane-inset)" : "pl-0"}`} data-testid="pane-row">
                                {/* The positioning context is INSIDE the padding: an
                                    absolutely-positioned child resolves against the padding
                                    box, so anchoring the tiles to the row itself would eat
                                    the air that lines the chat group's bottom edge up with
                                    the sidebar's. */}
                                <div ref={handleCanvasRef} className="relative h-full w-full" data-testid="pane-canvas">
                                {/* A tile opened after the window is live (a split, a conversation opened beside) rises in
                                    once; the tiles restored at launch are the population and stay still (Motion: card
                                    arrives). */}
                                <EnterScope scopeKey="pane-tiles" ids={chatGroups.groups.map((group) => group.id)}>
                                {chatGroups.groups.map((group) => {
                                const paneView = (chatGroups.contentById[group.id]?.view ?? "home") as InlineViewKey;
                                return (
                                <div
                                  key={group.id}
                                  /** Adjacent half-gutters make the same gap as navigation cards, independent of font scale. */
                                  className="absolute flex p-(--shell-card-half-gap)"
                                  /** Keep hidden tiles mounted to preserve running turns, stream subscriptions and stop controls. */
                                  style={{ ...areaStyle(group.box), ...(group.hidden ? { display: "none" } : {}) }}
                                  data-testid={`pane-cell:${group.id}`}
                                  data-hidden={group.hidden ? "true" : undefined}
                                >
                                  <OnboardingSurfaceVisibilityContext.Provider value={!group.hidden}>
                                  {/* The tile owns its conversation: every hook inside is
                                      keyed on its group-bound api, so two tiles stream at
                                      once without either seeing the other's transcript.

                                      A routed view replaces the conversation IN THE CELL,
                                      so it inherits the tile's box, its inset and its place
                                      in the split tree — and the panes beside it keep
                                      drawing whatever they hold. It is rendered from inside
                                      the tile's render prop because it carries the tile's
                                      own `settle` cards: the conversation behind the view
                                      is hidden rather than unmounted — the turn it may be
                                      streaming, its composer draft and its scroll position
                                      all live in here — and the cards its turn is parked
                                      on are drawn in the frame that IS visible, whichever
                                      that is. `contents` while the conversation draws, so
                                      the wrapper adds no box of its own. */}
                                  <ChatGroupSession
                                    key={movedTiles.get(group.id)?.count ?? 0}
                                    chatGroupId={group.id}
                                    takenConversation={movedTiles.get(group.id)?.taken}
                                    api={api}
                                    registry={chatGroupSessions}
                                    revealMessage={memoryMessageReveal}
                                    onMessageRevealHandled={handleMemoryMessageRevealHandled}
                                    env={chatGroupEnvironment}
                                    panelOpen={group.panelOpen}
                                    thumbnailOpen={group.thumbnailOpen}
                                    onThumbnailOpenChange={(open) => chatGroups.setThumbnailOpen(group.id, open)}
                                    focused={chatGroups.focusedId === group.id}
                                    // Route visibility hides the conversation dock; tree visibility decides whether its frame can draw cards or must park
                                    // them.
                                    hidden={group.hidden || paneView !== "home"}
                                    paneHidden={group.hidden}
                                    createdChat={movedTiles.has(group.id) ? undefined : createdChats.get(group.id)}
                                    newChatDeparturePending={newChatDeparture?.sourceId === group.id}
                                    isNewChatDepartureLocked={isNewChatDepartureLocked}
                                    newChatFocus={newChatFocus?.groupId === group.id ? newChatFocus : undefined}
                                    newChatNotice={newChatNotice?.groupId === group.id && laneNewChatNotice !== newChatNotice ? {
                                      visibleToast: newChatNotice.toast, onToastDismiss: dismissNewChatNotice,
                                    } : undefined}
                                    onSidePanelOpenChange={(open) => chatGroups.setPanelOpen(group.id, open)}
                                  >
                                    {({ actions, trailing, titleAccessory, content, settle, currentSessionId: tileSessionId }) => (
                                      <>
                                      {renderPaneRoute(paneView, group.id, settle, !group.hidden)}
                                      <div className={paneView === "home" ? "contents" : "hidden"}>
                                      <OnboardingSurfaceVisibilityContext.Provider value={!group.hidden && paneView === "home"}>
                                      <PaneFrame
                                        title={
                                          sessionDisplayTitle(
                                            tileSessionId,
                                            sessionsById.get(tileSessionId)?.title,
                                            t,
                                          )
                                          ?? t("mainToolbar.newChat")
                                        }
                                        icon={
                                          // The sidebar row's glyph, so the tile and the row that opened it read as one; the loader while
                                          // any of its chats is working. No badge: the tile draws its own cards.
                                          <AgentStatusGlyph
                                            size="md"
                                            mark={<MessageSquareText className="h-4 w-4" aria-hidden="true" />}
                                            working={workingSessions.has(tileSessionId)}
                                            badge={null}
                                            testId="pane-agent-status"
                                          />
                                        }
                                        focused={chatGroups.focusedId === group.id}
                                        amongSeveral={chatGroups.showsSeveral}
                                        enterId={group.id}
                                        onFocus={() => chatGroups.focus(group.id)}
                                        onSessionDrop={(sessionId, target) =>
                                          handleSessionDrop(group.id, sessionId, target)}
                                        onSurfaceDrop={(payload, target) =>
                                          handleSurfaceDrop(group.id, payload, target)}
                                        canSplit={chatGroups.canSplit}
                                        asideSlot
                                        bodyInset="none"
                                        lane={paneView === "home" ? paneLane(group.id, true) : undefined}
                                        trailing={trailing}
                                        titleAccessory={<>
                                          {titleAccessory}
                                          {!sessionsById.has(tileSessionId) && (
                                            <QueueCountBadge queue={queueCounts.get(tileSessionId)} testId="chat-header-queue-count" />
                                          )}
                                        </>}
                                        actions={actions}
                                        {...(chatGroups.canSplit ? {
                                          onSplit: (axis: PaneSplitAxis) => chatGroups.split(group.id, axis),
                                          splitFits: (axis: PaneSplitAxis) => chatGroups.splitFits(
                                            group.id, axis, measuredCanvasSize(chatGroupCanvasRef.current),
                                          ),
                                        } : {})}
                                        {...(chatGroups.closable ? { onClose: () => closeChatGroup(group.id) } : {})}
                                        {...(chatGroups.canMaximize ? {
                                          maximized: chatGroups.maximizedId === group.id,
                                          onToggleMaximize: () => chatGroups.toggleMaximize(group.id),
                                        } : {})}
                                        restoreAttention={paneRestoreAttention(group.id)}
                                      >
                                        {content}
                                      </PaneFrame>
                                      </OnboardingSurfaceVisibilityContext.Provider>
                                      </div>
                                      </>
                                    )}
                                  </ChatGroupSession>
                                  </OnboardingSurfaceVisibilityContext.Provider>
                                </div>
                                );
                                })}
                                </EnterScope>
                                {/* The boundaries sit in the shared gap the cells' half-gutters
                                    leave between tiles, so the bar's strip is exactly
                                    the gap and steals nothing from either transcript. */}
                                {chatGroups.gutters.map((gutter) => (
                                  <PaneGutter
                                    key={gutter.key}
                                    gutter={gutter}
                                    canvasRef={chatGroupCanvasRef}
                                    previewResize={chatGroups.previewResize}
                                    onResize={chatGroups.resize}
                                  />
                                ))}
                                </div>
                                </div>
                              </>
                            </PageShell>
                      </div>
                      </SurfaceMovesContext.Provider>
                    </ErrorBoundary>
                  </div>
                  {/* Conversation notices float above the composer; window notices stay in the notification centre.
                      The composer's own status sub-row keeps showing
                      the ring / permission / model cells. The conversation's tool
                      activity is derived inside ChatView and shown by the right-docked
                      ChatSidePanel, so its open-actions reach the workspace store. */}
                </main>
              </div>
            </div>

            <ApprovalRequestStatus queue={pendingAnswers.unattributed} />

            {/* App-level dialogs that remain available after removing setup flows. */}
            <HoldWhileClosing>{openSubAgentSession && <SubAgentConversationDialog api={api} session={sessionsById.get(openSubAgentSession.id) ?? openSubAgentSession} onClose={() => setOpenSubAgentSession(null)} />}</HoldWhileClosing>
            <RecentlyDeniedDialog open={recentlyDeniedOpen} onOpenChange={setRecentlyDeniedOpen} />
            <ArtifactShareDialog />
            <BackgroundWorkNotices cards={pluginCards} onOpenPluginSettings={openPluginSettings} />
            <WelcomeDialog
              request={onboarding.welcomeRequest}
              workspaceReady={workspaceHydrated}
              providerReady={effectiveLlmReady}
              modelMissing={activeChatModel?.kind === "none" && activeChatModel.reason === "no-model-selected"}
              modelChosen={chatModelConfigured === true}
              onShown={onboarding.markWelcomeSeen}
              onGateEvaluated={onboarding.recordWelcomeGateEvaluation}
              onOpenProviderSettings={openWelcomeProviderSettings}
              onOpenModelPicker={openWelcomeModelPicker}
              onReturnFromProviderSettings={handleInlineSettingsSaved}
              onSettle={onboarding.settleWelcome}
              onCloseForNow={onboarding.closeWelcomeForNow}
              onGoToChat={goToChat}
              onFocusComposer={focusComposer}
              onOpenGettingStarted={openGettingStartedFocused}
            />
            <DevConsoleToggle />
            {/* Every browser tab's page, laid over wherever the tab is shown
                (see WebSurfaceLayer). Portaled to <body>: no ancestor here may
                capture its fixed positioning or its stacking. */}
            <WebSurfaceLayer api={api} />
          </OverlayContextProvider>
          </ApprovalSurfaceProvider>
          </PaneChatNavigationProvider>
          </ApprovalHelpContext.Provider>
          </GettingStartedContext.Provider>
          </WorkflowProjects.Provider>
          </NotificationHistoryContext.Provider>
        </TooltipProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}
