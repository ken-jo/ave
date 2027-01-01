import { useTranscriptInteractions } from "../hooks/use-transcript-interactions.js";
import { EmptyState } from "../../../components/ui/empty-state.js";
import { Kbd } from "../../../components/ui/kbd.js";
import { BrowserAddressRow, SIDE_PANEL_ADDRESS_ROW_TEST_IDS } from "./BrowserAddressRow.js";
import { SELECTED_ROW_RAISE } from "./sidebar/SelectionPlate.js";
import { TerminalFileReviewBadge } from "./TerminalFileReviewBadge.js";
import { forgetTerminalFileReview } from "../preview/terminal-file-review.js";
import { disposeLiveTerminal } from "../preview/live-terminal-registry.js";
import { subscribeWebSurfaceLocations, subscribeWebSurfaces, webSurfaceLocation, webSurfaceTitle } from "../preview/web-surfaces.js";
import { browserTabFavicon, browserTabLabel } from "../preview/browser-tab-label.js";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { cn } from "../../../lib/utils.js";
import { useBrowserControlState } from "../preview/agent-browser-bridge.js";
import { browserTabOwners, tabVisibleTo, type WorkspaceTab, type WorkspaceTabKind, type WorkspaceTabsStore } from "../preview/workspace-tabs.js";
import {
  WORKSPACE_TAB_LAUNCHER,
} from "./command-actions.js";
import {
  Bot,
  LayoutGrid,
  PanelLeftOpen,
  Pin,
  Plus,
  X,
} from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../components/ui/tooltip.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu.js";
import { useTranslation } from "../../../i18n/react.js";
import { SIDE_PANEL_MIN_RESERVE } from "../../../shared/side-panel.js";
import { ToolActivityBody, ToolActivityWorkspace, toolActivityTotal, type ToolActivityState } from "./ToolActivity.js";
import { WorkPanelCard } from "./DockedWorkPanel.js";
import type { ApprovalRequest, AveApi } from "../types.js";
import type { ChatPreviewTarget, WorkspaceFileItem } from "../preview/preview-targets.js";
import type { WorkspaceChanges, FileWorkspaceReveal } from "../preview/workspace-changes.js";
import type { FileMentionReference } from "../../../shared/file-mention-reference.js";
import { SidePanelTerminal } from "./SidePanelTerminal.js";
import { SideChatView, type SideChatOpenRequest } from "./SideChatView.js";
import { ActiveSurfaceChip } from "./ActiveSurfaceChip.js";
import { SURFACE_DRAG_TYPE, decodeSurfaceDrag, encodeSurfaceDrag, isMovableTabKind, useSurfaceMoves, type MovableTabKind } from "../preview/surface-moves.js";
import { AgentStatusGlyph, type AgentStatusBadge } from "./AgentStatusGlyph.js";
import { TerminalAttentionDot } from "./TerminalAttentionDot.js";
import { useTerminalAttention } from "../preview/terminal-attention.js";
import { showActiveSurface } from "../preview/active-surface.js";
import { GuideCue } from "../onboarding/GuideCue.js";
import { BrowserSurfaceTools } from "./BrowserSurfaceTools.js";
import { HtmlPageView } from "./HtmlPageView.js";
import { navigateBrowserTabAsUser, useAgentControlledTabIds } from "../preview/agent-browser-bridge.js";
import { VerticalSplitLayout } from "./VerticalSplitLayout.js";
import { useVerticalSplit } from "../hooks/use-vertical-split.js";
import type { SubAgentSpawn } from "../subagents/types.js";
import { groupSubAgentSessions } from "../subagents/group-subagent-sessions.js";
import { useWorkflowTools } from "../hooks/use-workflow-tools.js";
import { useApprovalSurface } from "../hooks/use-approval.js";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { useTranscriptView } from "../state/transcript-view.js";
import { SubAgentModelLine } from "./ModelPickLine.js";
import { TranscriptRenderer } from "./TranscriptRenderer.js";
import type { SubAgentModel } from "../../../shared/subagent-events.js";
import { historyToEntries } from "../utils/history.js";
import { GuideReplyShownContext, GuideShownMark } from "../onboarding/GuideShownMark.js";
import {
  BrowserWorkspace,
  VisitedSites,
  FileBrowserWorkspace,
  PreviewWorkspace,
} from "./ChatSidePanelWorkspaces.js";
import {
  BROWSER_TARGET_KINDS,
  FILE_TARGET_KINDS,
  TAB_DRAG_THRESHOLD_PX,
  PreviewDetail,
  previewFillsPanel,
  UrlDocumentViewer,
  tabIcon, tabLabelKey,
} from "./ChatSidePanelPreview.js";
import { TEST_IDS, chatSidePanelLauncherTestId } from "../../../shared/test-ids.js";
import { useOptionalChatContext } from "../context/ChatContext.js";
import { DEFAULT_PROCESSING_DISPLAY_LEVEL } from "../../../shared/processing-display-level.js";
import type { AttachTextResult } from "../preview/composer-targets.js";
import { matchesShortcut, shortcutHint, useShortcutSettings } from "../hooks/use-shortcuts.js";

/** The panel keeps the side chat's agents only; its cards stay with the side-chat view. */
const drawsNoCard = (): boolean => false;

/** Status tone for the sub-agent list row badge. */
/** The label's tone follows the status slot's badge: the signal only for "needs your answer", never for a running agent. */
function subAgentStatusTone(status: SubAgentSpawn["status"]): string {
  if (status === "error") return "ave-mark-destructive";
  if (status === "waiting") return "text-signal";
  return "text-muted-foreground";
}

/** A sub-agent's state as the agent status slot draws it. Exhaustive, so a new status must decide its badge. */
function subAgentStatusBadge(status: SubAgentSpawn["status"]): AgentStatusBadge | null {
  switch (status) {
    case "running":
    case "done":
      return null;
    case "waiting":
      return "waiting";
    case "error":
      return "error";
    case "interrupted":
      return "exited";
    default: {
      const unhandled: never = status;
      throw new Error(`unhandled sub-agent status: ${String(unhandled)}`);
    }
  }
}

/**
 * One selectable row in the sub-agent list. Memoized so a live-updating spawn
 * (its turn count / status ticks as the agent runs) only re-renders its OWN row,
 * not every sibling — the list can hold many concurrent spawns.
 */
/** Localized status label for the sub-agent rail. */
function subAgentStatusLabel(status: SubAgentSpawn["status"], t: (key: string) => string): string {
  if (status === "error") return t("subAgentCard.statusError");
  if (status === "interrupted") return t("subAgentCard.statusInterrupted");
  if (status === "waiting") return t("subAgentCard.statusWaiting");
  if (status === "done") return t("subAgentCard.statusDone");
  return t("subAgentCard.statusRunning");
}

const SubAgentRow = memo(function SubAgentRow({
  spawn,
  active,
  onSelect,
}: {
  spawn: SubAgentSpawn;
  active: boolean;
  onSelect: (spawnId: string) => void;
}) {
  const { t } = useTranslation();
  return (
    // role="option": this row lives in a role="listbox"; aria-selected is valid
    // only on a listbox option (not a bare button).
    <button
      type="button"
      role="option"
      data-testid="chat-side-panel-subagent-row"
      aria-selected={active}
      className={cn(
        "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left text-micro hover:bg-muted/(--opacity-muted)",
        active ? "bg-accent text-accent-foreground" : "",
      )}
      onClick={() => onSelect(spawn.spawnId)}
    >
      <AgentStatusGlyph
        mark={<Bot className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
        working={spawn.status === "running"}
        badge={subAgentStatusBadge(spawn.status)}
        className="text-muted-foreground"
        testId="chat-side-panel-subagent-status"
        // The row's status text names the state; the slot would only repeat it.
        hiddenFromAccessibility
      />
      <span className="min-w-0 flex-1 truncate font-medium" title={spawn.title}>
        {spawn.title}
      </span>
      {spawn.model ? (
        <span className="max-w-32 shrink-0 truncate text-tiny text-muted-foreground" title={spawn.model.name} data-testid="chat-side-panel-subagent-model">
          {spawn.model.name}
        </span>
      ) : null}
      <span className={cn("shrink-0 text-tiny", subAgentStatusTone(spawn.status))}>
        {subAgentStatusLabel(spawn.status, t)}
      </span>
    </button>
  );
});

/**
 * The task text inside a profile-composed spawn prompt.
 *
 * `renderAgentProfilePrompt` wraps the user-facing task in
 * `<ave-agent-task>…</ave-agent-task>` after a `<ave-agent-profile>` block,
 * and `neutralizeAgentProfileFence` guarantees neither fence can occur inside
 * the wrapped content — so the first match IS the task, not a lookalike.
 * Returns null for a prompt that was never composed (plain spawns pass
 * instructions through verbatim, with no wrapper to strip).
 */
const AGENT_TASK_SECTION = /<ave-agent-task>\n?([\s\S]*?)\n?<\/ave-agent-task>/;
export function agentTaskFromComposedPrompt(text: string): string | null {
  const match = AGENT_TASK_SECTION.exec(text);
  const task = match?.[1]?.trim();
  return task && task.length > 0 ? task : null;
}

function subAgentTranscriptEntries(spawn: SubAgentSpawn, sourceEntries: ChatEntry[] = spawn.entries): ChatEntry[] {
  const first = sourceEntries[0];
  // Prefer the live spawn's own instructions; a RESTORED row has none, so fall
  // back to extracting the task from the persisted first user message — which
  // is the composed profile prompt, and showing it raw leaks the profile
  // preamble the live path never displays.
  const prompt = spawn.instructions?.trim()
    || (first?.kind === "user" ? agentTaskFromComposedPrompt(first.text) : null);
  if (!prompt) return sourceEntries;
  const bodyEntries = first?.kind === "user" ? sourceEntries.slice(1) : sourceEntries;
  return [{ kind: "user", text: prompt }, ...bodyEntries];
}

/** The names a row goes by, the exact one first: a round's message, a tool group's calls, else what the row says. */
function transcriptRowNames(entry: ChatEntry): string[] {
  switch (entry.kind) {
    case "assistant":
      return [...(entry.messageId ? [`message:${entry.messageId}`] : []), `text:${entry.text}`];
    case "tool_group":
      return [`tools:${JSON.stringify(entry.tools.map((tool) => tool.toolUseId))}`];
    case "user":
      return [`user:${entry.text}`];
    default:
      return [JSON.stringify(entry, (key, value) => (key === "createdAt" || key === "streaming" ? undefined : value))];
  }
}

/** The stored rows, then the live rows they do not hold yet. A stored tool group gives way to its live copy, which knows more. */
function mergeHydratedTranscriptWithLiveTail(hydratedEntries: ChatEntry[], liveEntries: ChatEntry[]): ChatEntry[] {
  if (hydratedEntries.length === 0) return liveEntries;
  if (liveEntries.length === 0) return hydratedEntries;
  const merged = [...hydratedEntries];
  const stored = new Map(hydratedEntries.flatMap((entry, index) => transcriptRowNames(entry).map((name) => [name, index] as const)));
  const tail: ChatEntry[] = [];
  // Backwards, because a thought has no name of its own: it goes with the row it led to.
  let nextIsStored = false;
  for (const entry of liveEntries.toReversed()) {
    const isWritten = entry.kind === "assistant" && entry.streaming === true;
    const at = isWritten ? undefined : stored.get(transcriptRowNames(entry)[0] ?? "");
    const isStored: boolean = entry.kind === "reasoning" ? nextIsStored : at !== undefined;
    if (!isStored) tail.unshift(entry);
    else if (at !== undefined && entry.kind === "tool_group") merged[at] = entry;
    nextIsStored = isStored;
  }
  return tail.length > 0 ? [...merged, ...tail] : merged;
}

type TranscriptHydration =
  | { key: string; status: "loading" }
  | { key: string; status: "failed" }
  | { key: string; status: "loaded"; entries: ChatEntry[]; model?: SubAgentModel };

export function SubAgentTranscriptDetail({
  api,
  visible,
  parentSessionId: panelSessionId,
  transcriptScope,
  sideChatSessionId,
  spawn,
}: {
  api: AveApi;
  parentSessionId?: string;
  transcriptScope?: "sidebar";
  sideChatSessionId: string | null;
  spawn: SubAgentSpawn;
  visible: boolean;
}) {
  const { t } = useTranslation();
  const chatContext = useOptionalChatContext();
  // The conversation that started THIS agent — the side chat's, for an agent
  // its turn spawned — and the panel's conversation only for a restored row.
  const parentSessionId = spawn.parentSessionId ?? panelSessionId;
  const isTerminalSpawn = spawn.status === "done" || spawn.status === "error" || spawn.status === "interrupted";
  const isSideChatSpawn = sideChatSessionId !== null && spawn.parentSessionId === sideChatSessionId;
  const hydrationKey = `${transcriptScope ?? (isSideChatSpawn ? "side-chat" : "tile")}\u0001${parentSessionId ?? ""}\u0001${spawn.childSessionId ?? ""}\u0001${isTerminalSpawn ? "terminal" : "active"}`;
  const getSubAgentTranscript = isSideChatSpawn
    ? api.sideChat?.getSubAgentTranscript
    : api.chatGetSubAgentTranscript;
  const [hydrated, setHydrated] = useState<TranscriptHydration | null>(null);
  useEffect(() => {
    if (!parentSessionId || !spawn.childSessionId || typeof getSubAgentTranscript !== "function") {
      setHydrated(null);
      return;
    }
    setHydrated({ key: hydrationKey, status: "loading" });
    let cancelled = false;
    void getSubAgentTranscript({
      originSessionId: parentSessionId,
      childSessionId: spawn.childSessionId,
      ...(transcriptScope ? { scope: transcriptScope } : {}),
    }).then((result) => {
      if (cancelled) return;
      setHydrated(result.ok
        ? { key: hydrationKey, status: "loaded", entries: historyToEntries(result.messages), model: result.model }
        : { key: hydrationKey, status: "failed" });
    }).catch(() => {
      // Fail closed for persisted transcript hydration. The child JSONL keyed by
      // childSessionId is the only persisted transcript SOT; parent tool results
      // are not used as a reconstruction source.
      if (cancelled) return;
      setHydrated({ key: hydrationKey, status: "failed" });
    });
    return () => {
      cancelled = true;
    };
  }, [getSubAgentTranscript, parentSessionId, spawn.childSessionId, hydrationKey, transcriptScope]);
  // Prevent a one-frame flash from the previous selection before effects run.
  const activeHydration = hydrated?.key === hydrationKey ? hydrated : null;
  const sourceEntries = useMemo(() => {
    const hydratedEntries = activeHydration?.status === "loaded" ? activeHydration.entries : [];
    if (spawn.childSessionId && hydratedEntries.length > 0) {
      return mergeHydratedTranscriptWithLiveTail(hydratedEntries, spawn.entries);
    }
    return spawn.entries;
  }, [activeHydration, spawn.childSessionId, spawn.entries]);
  const entries = useMemo(() => subAgentTranscriptEntries(spawn, sourceEntries), [spawn, sourceEntries]);
  const sessionId = spawn.childSessionId ?? spawn.spawnId;
  const transcriptView = useTranscriptView({
    tile: spawn.spawnId,
    scope: JSON.stringify([transcriptScope ?? (isSideChatSpawn ? "side-chat" : "tile"), parentSessionId]),
    lineage: sessionId,
  });
  const transcriptRoot = useRef<HTMLDivElement>(null);
  useTranscriptInteractions(transcriptView, transcriptRoot, !visible);
  const isHydrating = Boolean(parentSessionId && spawn.childSessionId
    && typeof getSubAgentTranscript === "function"
    && (!activeHydration || activeHydration.status === "loading"));
  // The file knows what happened after the last frame.
  const model = (isTerminalSpawn && activeHydration?.status === "loaded" ? activeHydration.model : undefined) ?? spawn.model;
  const isHydrationFailed = isTerminalSpawn && activeHydration?.status === "failed";
  return (
    <div ref={transcriptRoot} className="min-h-0 min-w-0 space-y-3 py-1" data-testid="chat-side-panel-subagent-transcript">
      {model ? <SubAgentModelLine model={model} parentSessionId={parentSessionId ?? undefined} /> : null}
      {isHydrating ? (
        <div role="status" className="py-1 text-micro text-muted-foreground">
          {t("subAgentCard.transcriptLoading")}
        </div>
      ) : null}
      {isHydrationFailed ? (
        <div role="alert" className="py-1 text-micro ave-mark-destructive">
          {t("subAgentCard.transcriptLoadFailed")}
        </div>
      ) : null}
      {entries.length > 0 ? (
        // A sub-agent's answers are not replies to the user, so they never count as Getting Started's first reply.
        <GuideReplyShownContext.Provider value={false}>
        <TranscriptRenderer
          view={transcriptView}
          observeTerminal={visible && Boolean(spawn.childSessionId)}
          entries={entries}
          streaming={spawn.status === "running"}
          currentSessionId={sessionId}
          workGroupsForceOpen
          processingDisplayLevel={
            chatContext?.processingDisplayLevel ?? DEFAULT_PROCESSING_DISPLAY_LEVEL
          }
        />
        </GuideReplyShownContext.Provider>
      ) : !isHydrating && !isHydrationFailed ? (
        <div className="py-1 text-micro text-muted-foreground">
          {spawn.status === "running"
            ? t("subAgentCard.statusRunning")
            : spawn.status === "waiting"
              ? t("subAgentCard.statusWaiting")
              : t("subAgentCard.summaryLabel")}
        </div>
      ) : null}
      {spawn.errorMessage ? (
        <div className="rounded border border-destructive-fill bg-destructive-wash px-2 py-1 text-dense text-foreground [&>svg]:text-destructive-fill">
          {spawn.errorMessage}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Sub-agent viewer tab. Top pane = the list of this chat's sub-agent spawns
 * (live + completed); bottom pane = the SELECTED spawn's transcript/tool-activity
 * via a sub-agent-only expanded transcript renderer. Only the selected spawn is
 * rendered in detail (not every transcript), and the list rows are memoized, so a chat that fanned out many
 * agents stays cheap. The top↕bottom split persists via sidePanelSplitSubagentPercent.
 */
function SubAgentViewer({
  api,
  visible,
  parentSessionId,
  sideChatSessionId,
  subAgentSpawns,
}: {
  api: AveApi;
  parentSessionId?: string;
  sideChatSessionId: string | null;
  subAgentSpawns: SubAgentSpawn[];
  visible: boolean;
}) {
  const { t } = useTranslation();
  const { topPercent, setTopPercent, commitTopPercent } = useVerticalSplit(api, "sidePanelSplitSubagentPercent");
  const [selectedSpawnId, setSelectedSpawnId] = useState<string | null>(null);
  // Unify each spawn with its resume segments (JOIN KEY = childSessionId) into a
  // single row with a concatenated transcript. The prop stays a FLAT list (one
  // spawn source of truth prop-drilled from ChatView) — grouping is a viewer-only
  // presentation concern applied here.
  const groupedSpawns = useMemo(() => groupSubAgentSessions(subAgentSpawns), [subAgentSpawns]);
  // Running spawns first (the user usually wants the live one), then completed.
  const orderedSpawns = useMemo(() => {
    const running = groupedSpawns.filter((spawn) => spawn.status === "running");
    const rest = groupedSpawns.filter((spawn) => spawn.status !== "running");
    return [...running, ...rest];
  }, [groupedSpawns]);
  // Pin the detail to the CHOSEN spawnId. The synchronous `?? orderedSpawns[0]`
  // fallback only applies while nothing is chosen yet (no first-render flash);
  // once a spawn resolves, `.find` keeps it, so a status flip that reorders the
  // list (running→done reshuffles `orderedSpawns`) can never silently jump the
  // viewed spawn out from under the user. The effect below persists the seed
  // into `selectedSpawnId` so the row highlight (`active`) matches the detail.
  const selectedSpawn = useMemo(
    () => orderedSpawns.find((spawn) => spawn.spawnId === selectedSpawnId) ?? orderedSpawns[0] ?? null,
    [orderedSpawns, selectedSpawnId],
  );

  useEffect(() => {
    if (orderedSpawns.length === 0) {
      if (selectedSpawnId !== null) setSelectedSpawnId(null);
      return;
    }
    // Seed / re-pin only when the current selection is absent — never when it
    // still resolves, so an in-place list reorder does not move the selection.
    if (!selectedSpawnId || !orderedSpawns.some((spawn) => spawn.spawnId === selectedSpawnId)) {
      setSelectedSpawnId(orderedSpawns[0].spawnId);
    }
  }, [orderedSpawns, selectedSpawnId]);

  if (orderedSpawns.length === 0) {
    return (
      <EmptyState align="center" className="h-full min-h-0 w-full p-6" data-testid="chat-side-panel-subagent-empty"
        icon={<Bot className="h-4 w-4" />} title={t("chatPreviewRail.subagentEmpty")} />
    );
  }

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden" data-testid="chat-side-panel-subagent-viewer">
      <VerticalSplitLayout
        topPercent={topPercent}
        onDragChange={setTopPercent}
        onCommit={commitTopPercent}
        ariaLabel={t("chatPreviewRail.resizeSubagentPanels")}
        testId="chat-side-panel-subagent-split-layout"
        separatorTestId="chat-side-panel-subagent-splitter"
        top={
          // role="listbox" makes each row's aria-selected valid (it is only
          // meaningful on option/row/tab/… children of a select container).
          <div
            role="listbox"
            aria-label={t("chatPreviewRail.subagentListLabel")}
            className="min-h-0 space-y-1 p-2"
            data-testid="chat-side-panel-subagent-list"
          >
            {orderedSpawns.map((spawn) => (
              <SubAgentRow
                key={spawn.spawnId}
                spawn={spawn}
                active={spawn.spawnId === selectedSpawn?.spawnId}
                onSelect={setSelectedSpawnId}
              />
            ))}
          </div>
        }
        bottom={
          <div className="min-h-0 p-3" data-testid="chat-side-panel-subagent-detail">
            {selectedSpawn ? (
              <SubAgentTranscriptDetail
                api={api}
                visible={visible}
                {...(parentSessionId ? { parentSessionId } : {})}
                sideChatSessionId={sideChatSessionId}
                spawn={selectedSpawn}
              />
            ) : (
              <div className="text-micro text-muted-foreground">{t("chatPreviewRail.subagentSelectHint")}</div>
            )}
          </div>
        }
      />
    </div>
  );
}



function tabTestId(kind: WorkspaceTabKind): string {
  switch (kind) {
    case "file-browser":
      return "chat-side-panel-tab-file-browser";
    case "browser":
      return "chat-side-panel-tab-browser";
    case "preview":
      return "chat-side-panel-tab-preview";
    case "terminal":
      return "chat-side-panel-tab-terminal";
    case "subagent":
      return "chat-side-panel-tab-subagent";
    case "activity":
      return "chat-side-panel-tab-activity";
    case "side-chat":
      return "chat-side-panel-tab-side-chat";
  }
}

/**
 * Tab label: container tabs show `{kind}` alone, appending the `{ordinal}` (e.g.
 * "Browser 2") ONLY when `showOrdinal` is set — the caller sets it when 2+
 * container tabs of the same kind coexist, so a lone tab reads "Browser" with no
 * meaningless "1". Content tabs show the item they point at (preview-target
 * title, or the URL host) and ignore the ordinal entirely.
 */
function tabLabel(
  tab: WorkspaceTab,
  targetById: Map<string, ChatPreviewTarget>,
  t: (key: string) => string,
  showOrdinal: boolean,
): string {
  if (!tab.content) {
    const base = t(tabLabelKey(tab.kind));
    const numbered = showOrdinal ? `${base} ${tab.ordinal}` : base;
    // A browser tab is named by the page it shows; "Browser" is only the name of a tab with no page yet.
    return tab.kind === "browser" ? browserTabLabel(tab.id, numbered) : numbered;
  }
  if (tab.content.source === "browser") {
    const title = webSurfaceTitle(tab.id)?.trim();
    if (title && title !== "about:blank") return title;
    const url = webSurfaceLocation(tab.id) ?? tab.content.url;
    try {
      return new URL(url).hostname || url;
    } catch {
      return url;
    }
  }
  return targetById.get(tab.content.targetId)?.title ?? t(tabLabelKey("preview"));
}

/**
 * Renders a CONTENT tab — a tab that points at one specific item. Browser
 * content reuses the sandboxed webview shell (`UrlDocumentViewer`); preview
 * content renders its target via the shared detail/body pair. Unlike container
 * tabs it does not carry the per-kind list — it shows exactly one thing.
 */
function ContentTabView({
  api,
  sessionId,
  visible,
  tab,
  targetById,
  manualUrl,
  onBrowserUrlChange,
  composerGroupId,
}: {
  api: AveApi;
  sessionId?: string;
  visible: boolean;
  tab: WorkspaceTab;
  targetById: Map<string, ChatPreviewTarget>;
  manualUrl: string | null;
  onBrowserUrlChange: (tabId: string, url: string) => void;
  composerGroupId?: string | undefined;
}) {
  const { t } = useTranslation();
  const content = tab.content;
  // Memoized synthetic url target for browser content tabs — rebuilding it every
  // render would remount the sandboxed webview on unrelated re-renders. The url
  // is already store-validated (normalizeContentRef) and re-validated by the
  // shared url-safety SOT inside UrlDocumentViewer; `new URL` here only derives
  // the display title, not a safety gate.
  const browserTarget = useMemo<Extract<ChatPreviewTarget, { kind: "url" }> | null>(() => {
    if (content?.source !== "browser") return null;
    const url = manualUrl ?? content.url;
    let title: string;
    try {
      title = new URL(url).hostname || url;
    } catch {
      title = url;
    }
    return {
      id: `content-browser:${tab.id}`,
      kind: "url",
      title,
      sourceLabel: t("chatPreviewRail.manualUrlSource"),
      createdOrder: Number.MAX_SAFE_INTEGER,
      url,
      origin: "address",
    };
  }, [content, manualUrl, tab.id, t]);
  if (!content) return null;
  if (browserTarget) {
    return (
      <div className="flex h-full min-h-0 flex-col" data-testid="chat-side-panel-content-browser" data-tab-id={tab.id}>
      <GuideShownMark milestone="tool-tab" shown={visible} />
      <BrowserAddressRow api={api} tabId={tab.id} chrome="background" testIds={SIDE_PANEL_ADDRESS_ROW_TEST_IDS}
        fallbackUrl={browserTarget.url} visible={visible} onNavigate={(url) => onBrowserUrlChange(tab.id, url)} />
      <BrowserSurfaceTools api={api} tabId={tab.id} agentOpened={tab.agentRequestId !== undefined} composerGroupId={composerGroupId} visible={visible} onOpenUrl={(url) => {
        void navigateBrowserTabAsUser(api, tab.id, () => onBrowserUrlChange(tab.id, url));
      }} />
      <UrlDocumentViewer
        api={api}
        sessionId={sessionId}
        target={browserTarget}
        showHeader={false}
        surfaceTabId={tab.id}
        browserTab={{ tabId: tab.id, ...(tab.agentRequestId === undefined ? {} : { agentRequestId: tab.agentRequestId }) }}
      />
      </div>
    );
  }
  const target = content.source === "preview" ? targetById.get(content.targetId) : undefined;
  if (!target) {
    return (
      <div className="p-4 text-micro text-muted-foreground" data-testid="chat-side-panel-content-unavailable" data-tab-id={tab.id}>
        {t("chatPreviewRail.contentUnavailable")}
      </div>
    );
  }
  if (target.kind === "html") return <HtmlPageView target={target} />;
  return (
    <div
      className={previewFillsPanel(target) ? "flex h-full min-h-0 flex-col overflow-auto p-3" : "h-full min-h-0 overflow-auto p-3"}
      data-testid="chat-side-panel-content-view"
      data-tab-id={tab.id}
    >
      <PreviewDetail api={api} sessionId={sessionId} target={target} visible={visible} />
    </div>
  );
}

/**
 * The launcher item list (§6.10.3), rendered from the single SOT
 * `WORKSPACE_TAB_LAUNCHER` in `command-actions.ts`. It is used in TWO places —
 * the empty-state picker (`WorkspaceLauncher`) and the tab-bar "+" dropdown
 * (`WorkspaceLauncherMenu`) — so both surfaces share one list and one set of
 * shortcuts. `renderItem` lets each surface wrap a row in its own element
 * (a plain `button` for the inline list, a `DropdownMenuItem` for the menu).
 */
function LauncherItems({
  onOpen,
  renderItem,
}: {
  onOpen: (kind: WorkspaceTabKind) => void;
  renderItem: (item: (typeof WORKSPACE_TAB_LAUNCHER)[number], children: ReactElement, onSelect: () => void) => ReactElement;
}) {
  const { t } = useTranslation();
  useShortcutSettings();
  return (
    <>
      {WORKSPACE_TAB_LAUNCHER.map((item) => {
        const Icon = item.icon;
        const label = t(item.labelKey);
        const hint = item.shortcutId ? shortcutHint(item.shortcutId) : null;
        const row = (
          <>
            <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{label}</span>
            {hint ? (
              <Kbd>{hint}</Kbd>
            ) : null}
          </>
        );
        return renderItem(item, row, () => onOpen(item.kind));
      })}
    </>
  );
}

/**
 * Empty-state launcher (§6.10.3). Renders when the workspace has no tabs — a
 * vertical, centered picker of the openable content kinds. Shares the item list
 * with the tab-bar "+" dropdown via `LauncherItems`.
 */
function WorkspaceLauncher({
  onOpen,
  visitedSites,
  onOpenActivityTab,
  activity,
  onOpenActivityItem,
  onOpenActivityItemPinned,
  onOpenActivityItemInSystemApp,
}: {
  onOpen: (kind: WorkspaceTabKind) => void;
  /** The conversation's pages, found here rather than inside a browser tab. */
  visitedSites: ReactNode;
  /** The activity tab, reused if one is already open — the compact report's way to the full lists. */
  onOpenActivityTab: () => void;
} & Pick<ChatSidePanelProps, "activity" | "onOpenActivityItem" | "onOpenActivityItemPinned" | "onOpenActivityItemInSystemApp">) {
  const { t } = useTranslation();
  // The empty panel is where the conversation's tool activity reads best: no
  // tab is competing for the space, and the items there open the very tabs
  // the picker below offers.
  const showActivity = toolActivityTotal(activity) > 0;
  const showVisited = visitedSites !== null;
  return (
    <div
      className={cn(
        "flex h-full min-h-0 w-full flex-col overflow-auto p-6",
        showActivity || showVisited ? "gap-4" : "items-center justify-center",
      )}
      data-testid="chat-side-panel-launcher"
    >
      {showVisited ? (
        <div className="flex max-h-[40%] min-h-0 w-full shrink-0 flex-col overflow-hidden rounded-md border" data-testid="chat-side-panel-launcher-visited">
          {visitedSites}
        </div>
      ) : null}
      {showActivity ? (
        <div
          className="flex max-h-[50%] min-h-0 w-full shrink-0 flex-col overflow-hidden"
          data-testid="chat-side-panel-launcher-tool-activity"
        >
          <ToolActivityBody
            activity={activity}
            onOpenItem={onOpenActivityItem}
            onOpenItemPinned={onOpenActivityItemPinned}
            onOpenItemInSystemApp={onOpenActivityItemInSystemApp}
            onOpenActivityTab={onOpenActivityTab}
          />
        </div>
      ) : null}
      <div className={cn("w-full max-w-xs space-y-3", (showActivity || showVisited) && "self-center")}>
        <div className="flex flex-col items-center gap-1 text-center">
          <LayoutGrid className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <div className="text-body-sm font-semibold">{t("chatPreviewRail.launcher.title")}</div>
          <div className="text-dense text-muted-foreground">{t("chatPreviewRail.launcher.subtitle")}</div>
        </div>
        <div className="space-y-1" role="menu" aria-label={t("chatPreviewRail.launcher.title")}>
          <LauncherItems
            onOpen={onOpen}
            renderItem={(item, children, onSelect) => (
              <button
                key={item.kind}
                type="button"
                role="menuitem"
                data-testid={chatSidePanelLauncherTestId(item.kind)}
                className="flex w-full items-center gap-3 rounded-md border px-3 py-2.5 text-left text-body-sm hover:bg-muted/(--opacity-muted)"
                onClick={onSelect}
              >
                {children}
              </button>
            )}
          />
        </div>
      </div>
    </div>
  );
}

/**
 * Tab-bar "+" button — opens the same launcher as a dropdown menu. Replaces the
 * old scattered per-kind add-tab buttons; the SOT list drives both this and the
 * empty-state picker.
 */
function WorkspaceLauncherMenu({ onOpen }: { onOpen: (kind: WorkspaceTabKind) => void }) {
  const { t } = useTranslation();
  const label = t("chatPreviewRail.launcher.addTab");
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              data-testid="chat-side-panel-add-tab"
              aria-label={label}
              title={label}
            >
              <Plus className="h-3.5 w-3.5" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-52" data-testid="chat-side-panel-launcher-menu">
        <LauncherItems
          onOpen={onOpen}
          renderItem={(item, children, onSelect) => (
            <DropdownMenuItem
              key={item.kind}
              data-testid={`chat-side-panel-launcher-menu-${item.kind}`}
              className="flex items-center gap-3"
              onSelect={onSelect}
            >
              {children}
            </DropdownMenuItem>
          )}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface ChatSidePanelProps {
  api: AveApi;
  /** The approvals waiting for the user, which mark the pages still waiting to open. */
  pendingApprovals?: readonly ApprovalRequest[];
  /** Whether the column fits and is drawn, independent of retained tab state. */
  visible?: boolean;
  sessionId?: string;
  targets: ChatPreviewTarget[];
  files: WorkspaceFileItem[];
  changes?: WorkspaceChanges;
  revealRequest?: FileWorkspaceReveal | null;
  onReference?: (reference: FileMentionReference) => void;
  onFileReference?: (path: string) => AttachTextResult;
  selectedId: string | null;
  onSelect: (id: string) => void;
  /**
   * Workspace-tab store, lifted out of this component (see
   * `preview/workspace-tabs.ts`). ChatSidePanel is unmounted whenever the rail
   * closes / the view leaves home / the session switches; owning tab state here
   * would destroy it on every such transition. The store lives at ChatView
   * level so tab state survives.
   */
  workspaceTabs: WorkspaceTabsStore;
  /**
   * This chat's sub-agent spawns (live + completed), sourced from ChatView's
   * spawn stream. Drives the subagent viewer tab. Prop-drilled rather than
   * re-subscribed here so there is one spawn source of truth.
   */
  subAgentSpawns: SubAgentSpawn[];
  /** Docked panel width (px), owned by ChatView (usePanelWidth). */
  width: number;
  /** Drag-live width update — state only, no persist. */
  onWidthChange: (px: number) => void;
  /** The range the split bar may move in — set by the tile the panel is a column of. */
  minWidth?: number;
  maxWidth?: number;
  /** Persist width (drag-end / keyboard step). */
  onWidthCommit: (px: number) => void;
  /**
   * Docked flex slot whose outer width is the persisted panel width. Live drag
   * writes target this slot so the card can reserve its `mr-2` inset without
   * overflowing into the chat column.
   */
  resizeElementRef?: { current: HTMLElement | null };
  /** The card's own close. It stands beside the group header, over it when floating, so this is the way out. */
  onClose: () => void;
  /** A stored side chat a sidebar row asked this tile's rail to show. */
  sideChatOpenRequest?: SideChatOpenRequest | undefined;
  /** Tell the window its conversation list is stale — a side-chat turn moves a row in it. */
  onSessionsChanged?: (() => void | Promise<void>) | undefined;
  /** The side chat holds a card the user cannot see — its tab carries the attention dot while it is not the active one. */
  sideChatPendingAnswer?: boolean;
  /** A turn is running in the side chat — its tab's glyph gives way to the loader. The flag the side chat publishes, the
   * same one `workingSessionIds` reads for its sidebar row. */
  sideChatWorking?: boolean;
  /**
   * What this conversation did — the empty launcher shows it above the tab
   * picker, so an open panel with nothing in it still says something, and the
   * activity tab lists all of it.
   */
  activity: ToolActivityState;
  onOpenActivityItem?: (target: string, web: boolean) => void;
  onOpenActivityItemPinned?: (target: string, web: boolean) => void;
  onOpenActivityItemInSystemApp?: (target: string, web: boolean) => void;
  /**
   * Attach text to the conversation's composer as a pasted-text chip — how a
   * terminal block reaches the chat. Returns false when the composer is full.
   */
  onAttachText?: (text: string) => AttachTextResult;
  /** The tile this panel belongs to — where a pane's surface lands when moved here. */
  chatGroupId?: string;
  className?: string;
}

export function ChatSidePanel({
  api,
  pendingApprovals,
  visible = true,
  sessionId,
  targets,
  files,
  changes,
  revealRequest,
  onReference,
  onFileReference,
  selectedId,
  onSelect,
  workspaceTabs,
  subAgentSpawns,
  width,
  minWidth = SIDE_PANEL_MIN_RESERVE,
  maxWidth = Number.POSITIVE_INFINITY,
  onWidthChange,
  onWidthCommit,
  resizeElementRef,
  onClose,
  sideChatOpenRequest,
  onSessionsChanged,
  sideChatPendingAnswer = false,
  sideChatWorking = false,
  activity,
  onOpenActivityItem,
  onOpenActivityItemPinned,
  onOpenActivityItemInSystemApp,
  onAttachText,
  chatGroupId,
  className = "",
}: ChatSidePanelProps) {
  const { t } = useTranslation();
  // Terminals and pages move between this panel and the main area. Absent
  // outside the app shell (a panel rendered on its own has no main area).
  const surfaceMoves = useSurfaceMoves();
  const canMoveSurfaces = surfaceMoves !== null && chatGroupId !== undefined;
  const [stripDropActive, setStripDropActive] = useState(false);
  // The terminal tab showing its 변경 파일 view instead of the shell, if any.
  const [terminalChangesTabId, setTerminalChangesTabId] = useState<string | null>(null);
  const terminalAttention = useTerminalAttention();

  // The sub-agents the side chat's own turns started. The tile's list above
  // holds only the tile's conversation, and the tile drops a side chat's
  // frames as another conversation's — so the panel keeps them, and the
  // sub-agent tab draws both (#2345). The panel and not the side-chat view:
  // closing the side-chat tab unmounts the view, but its loop keeps running in
  // main, and so do the agents it started. Their later frames still land here.
  // The side chat names its session; questions and skills stay with the view.
  const sideChatSessionIdRef = useRef<string | null>(null);
  const sideChatEventsOwnedRef = useRef(false);
  const sideChatClaimRef = useRef<(() => boolean) | null>(null);
  const { claims } = useApprovalSurface();
  useLayoutEffect(() => claims.subscribe(() => {
    const current = sideChatSessionIdRef.current;
    // Keep observing after the side tab closes. Releasing it alone preserves
    // its pending child frames; another view's acquisition revokes new events.
    if (current !== null && claims.ownerOf(current) === `side-chat:${current}` &&
        sideChatClaimRef.current?.() !== true) {
      sideChatEventsOwnedRef.current = false;
    }
  }), [claims]);
  const [sideChatSessionId, setSideChatSessionId] = useState<string | null>(null);
  const ownsSideChatAgent = useCallback(
    (parentSessionId: string) => sideChatEventsOwnedRef.current && parentSessionId === sideChatSessionIdRef.current,
    [],
  );
  const {
    subAgentSpawns: sideChatSubAgentSpawns,
    resetForNewSession: forgetSideChatAgents,
  } = useWorkflowTools(api, { ownsSession: ownsSideChatAgent, drawsSession: drawsNoCard });
  const handleSideChatSession = useCallback((sessionId: string) => {
    sideChatEventsOwnedRef.current = true;
    if (sessionId === sideChatSessionIdRef.current) return;
    // A new or loaded side chat does not inherit the previous one's agents.
    sideChatSessionIdRef.current = sessionId;
    setSideChatSessionId(sessionId);
    forgetSideChatAgents();
  }, [forgetSideChatAgents]);
  const handleSideChatClaim = useCallback((isCurrent: () => boolean) => {
    // Keep retained child history and its transcript origin when ownership moves.
    sideChatClaimRef.current = isCurrent;
    sideChatEventsOwnedRef.current = true;
  }, []);
  const panelSubAgentSpawns = useMemo(() => {
    if (sideChatSubAgentSpawns.length === 0) return subAgentSpawns;
    const listed = new Set(subAgentSpawns.map((spawn) => spawn.spawnId));
    return [
      ...subAgentSpawns,
      ...sideChatSubAgentSpawns.filter((spawn) => !listed.has(spawn.spawnId)),
    ];
  }, [subAgentSpawns, sideChatSubAgentSpawns]);

  // ─── Tab-bar horizontal scroll / drag-pan (diagnosis ②) ──────────────────
  const tabScrollElRef = useRef<HTMLDivElement | null>(null);
  const wheelCleanupRef = useRef<(() => void) | null>(null);
  // dragging = pointer is down and tracked; moved = pan threshold crossed (so
  // the trailing click is swallowed instead of selecting/closing a tab).
  const tabDragRef = useRef({ dragging: false, startX: 0, startScroll: 0, moved: false });
  useEffect(() => () => wheelCleanupRef.current?.(), []);

  // Wheel (vertical → horizontal) + overflow tracking. Bound as a NON-passive
  // native listener via a callback ref: React's onWheel is passive, so its
  // preventDefault() is ignored (and the tab strip is conditionally rendered,
  // so useEffect([]) would miss the mount). ResizeObserver keeps overflow live.
  const attachTabScroll = useCallback((node: HTMLDivElement | null) => {
    wheelCleanupRef.current?.();
    wheelCleanupRef.current = null;
    tabScrollElRef.current = node;
    if (!node) return;
    const onWheel = (event: WheelEvent) => {
      if (node.scrollWidth <= node.clientWidth) return; // no overflow → let it be
      const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (delta === 0) return;
      node.scrollLeft += delta;
      event.preventDefault(); // suppress ancestor vertical scroll / history back
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    wheelCleanupRef.current = () => node.removeEventListener("wheel", onWheel);
  }, []);

  const onTabPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    // Mouse-only: touch already gets native `overflow-x-auto` panning; a second
    // handler would double-scroll. Right/middle buttons never start a pan.
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    // A terminal or page tab is dragged out to the main area instead of panning.
    if ((event.target as HTMLElement).closest('[draggable="true"]')) return;
    const el = tabScrollElRef.current;
    if (!el) return;
    tabDragRef.current = { dragging: true, startX: event.clientX, startScroll: el.scrollLeft, moved: false };
  };
  const onTabPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const st = tabDragRef.current;
    const el = tabScrollElRef.current;
    if (!st.dragging || !el) return;
    const dx = event.clientX - st.startX;
    if (!st.moved && Math.abs(dx) > TAB_DRAG_THRESHOLD_PX) {
      st.moved = true;
      el.setPointerCapture?.(event.pointerId);
      el.dataset.dragging = "true"; // cursor: grabbing, no re-render
    }
    if (st.moved) el.scrollLeft = st.startScroll - dx;
  };
  const onTabPointerEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    const st = tabDragRef.current;
    const el = tabScrollElRef.current;
    if (st.moved && el) {
      el.releasePointerCapture?.(event.pointerId);
      delete el.dataset.dragging;
    }
    st.dragging = false; // st.moved kept so onClickCapture can swallow the click
  };
  const onTabClickCapture = (event: React.MouseEvent<HTMLDivElement>) => {
    if (tabDragRef.current.moved) {
      event.preventDefault();
      event.stopPropagation();
      tabDragRef.current.moved = false;
    }
  };

  const {
    tabs: allTabs,
    activeTabId,
    browserUrlByTab,
    setActiveTabId,
    addTab,
    ensureContainerTab,
    promoteToPinned,
    closeTab,
    setBrowserTabUrl,
  } = workspaceTabs;
  const [, setBrowserMetadataRevision] = useState(0);
  useEffect(() => subscribeWebSurfaceLocations(() => setBrowserMetadataRevision((revision) => revision + 1)), []);
  // Titles and icons arrive through the surface registry's own notifications.
  useEffect(() => subscribeWebSurfaces(() => setBrowserMetadataRevision((revision) => revision + 1)), []);
  const browserControl = useBrowserControlState();
  const visibleOwners = browserTabOwners(sessionId, browserControl.tabs.map((tab) => tab.owner));
  const tabs = allTabs.filter((tab) => tabVisibleTo(tab, sessionId, visibleOwners));

  // #1444: closing a terminal tab must also kill its live PTY in the main
  // process (the store only drops the tab record). Non-terminal tabs are
  // unaffected.
  const closeWorkspaceTab = useCallback(
    (id: string) => {
      const closing = tabs.find((tab) => tab.id === id);
      if (closing?.kind === "terminal") {
        forgetTerminalFileReview(id);
        void api.terminal?.kill(id);
        disposeLiveTerminal(id);
      }
      closeTab(id);
    },
    [tabs, api, closeTab],
  );

  const targetById = useMemo(
    () => new Map(targets.map((target) => [target.id, target])),
    [targets],
  );
  const browserTargets = useMemo(
    () => targets.filter((target) => BROWSER_TARGET_KINDS.has(target.kind)),
    [targets],
  );
  // #1444: the terminal tab is now a REAL interactive PTY, so the read-only
  // tool-shell command outputs (formerly filtered into the old TerminalWorkspace)
  // are folded into the review/preview tab — nothing is lost, and the terminal
  // tab hosts a live shell instead.
  const previewTargets = useMemo(
    () => targets.filter((target) => !FILE_TARGET_KINDS.has(target.kind) && !BROWSER_TARGET_KINDS.has(target.kind)),
    [targets],
  );
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0] ?? null;
  // The side chat stays MOUNTED while any side-chat tab exists, whichever tab
  // is up: it is a drawing surface of its own, holding its session, its
  // approval claim and the questions its turn parked. Unmounting it on a tab
  // switch would drop all three — and a question dropped here is a gate the
  // host keeps waiting on with no card left anywhere to answer it.
  // A terminal or page brought to the front here becomes what the side chat
  // acts on (see `preview/active-surface.ts`). Keyed by the tab alone: a label
  // that changes later does not re-take a target the user dropped.
  const frontSurface = activeTab && isMovableTabKind(activeTab.kind)
    ? { kind: activeTab.kind, tabId: activeTab.id, label: tabLabel(activeTab, targetById, t, true) }
    : null;
  const frontSurfaceRef = useRef(frontSurface);
  frontSurfaceRef.current = frontSurface;
  useEffect(() => {
    if (frontSurfaceRef.current) showActiveSurface(frontSurfaceRef.current);
  }, [frontSurface?.tabId]);
  const sideChatActive = activeTab?.kind === "side-chat" && !activeTab.content;
  const sideChatMounted = tabs.some((tab) => tab.kind === "side-chat" && !tab.content);
  // Every chat's pages, so switching chats never unloads one.
  const pageTabs = useMemo(() => allTabs.filter((tab) => tab.content !== null
    && (tab.content.source === "browser" || targetById.get(tab.content.targetId)?.kind === "html")), [allTabs, targetById]);
  const agentControlledTabIds = useAgentControlledTabIds();


  // Panel-scoped launcher shortcuts (§6.10.3). Bound only while the panel is
  // mounted so ⌘T/⌘P/⌃⇧G reach the workspace rail without stealing app-wide
  // keys (none of these three are bound elsewhere — verified). Ignored when a
  // text input/textarea/contenteditable is focused so typing is not hijacked.
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const activeElement = document.activeElement as HTMLElement | null;
      if (activeElement) {
        const tag = activeElement.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || activeElement.isContentEditable) return;
      }
      for (const item of WORKSPACE_TAB_LAUNCHER) {
        if (item.shortcutId && matchesShortcut(item.shortcutId, event)) {
          event.preventDefault();
          addTab(item.kind);
          return;
        }
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [addTab]);

  // Keep the active tab in view when it changes / the strip resizes. Uses
  // getBoundingClientRect + manual scrollLeft (not scrollIntoView) so it never
  // nudges the ancestor vertical scroll.
  useEffect(() => {
    const el = tabScrollElRef.current;
    if (!el || !activeTab) return;
    const tabEl = el.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(activeTab.id)}"]`);
    if (!tabEl) return;
    const c = el.getBoundingClientRect();
    const r = tabEl.getBoundingClientRect();
    if (r.left < c.left) el.scrollLeft -= (c.left - r.left) + 8;
    else if (r.right > c.right) el.scrollLeft += (r.right - c.right) + 8;
  }, [activeTab, tabs.length]);

  // The panel's tabs ARE its header: the card carries them itself, in every
  // mode, so the group header above stays the conversation's line alone.
  const tabStripContent = (
    <div
      className={cn(
        "flex min-w-0 shrink-0 items-center gap-2 border-b px-2 py-1",
        stripDropActive && "bg-primary/(--opacity-subtle) ring-2 ring-inset ring-primary",
      )}
      data-testid="chat-side-panel-tab-strip"
      data-native-page-chrome="card"
      data-drop-target={stripDropActive ? "true" : undefined}
      // A pane's terminal or page, dragged by its header, lands in these tabs.
      {...(canMoveSurfaces ? {
        onDragOver: (event: React.DragEvent<HTMLDivElement>) => {
          if (!event.dataTransfer.types.includes(SURFACE_DRAG_TYPE)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setStripDropActive(true);
        },
        onDragLeave: () => setStripDropActive(false),
        onDrop: (event: React.DragEvent<HTMLDivElement>) => {
          setStripDropActive(false);
          if (!event.dataTransfer.types.includes(SURFACE_DRAG_TYPE)) return;
          event.preventDefault();
          const payload = decodeSurfaceDrag(event.dataTransfer.getData(SURFACE_DRAG_TYPE));
          if (payload && "pane" in payload.from) surfaceMoves!.paneToSide(payload.from.pane, chatGroupId);
        },
      } : {})}
    >
          <div
            ref={attachTabScroll}
            role="tablist"
            aria-label={t("chatPreviewRail.tabsLabel")}
            data-testid="chat-side-panel-tab-scroll"
            className="@container/terminal-title -m-1 min-w-0 flex-1 cursor-grab overflow-x-auto overscroll-x-contain p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden data-[dragging=true]:cursor-grabbing"
            onPointerDown={onTabPointerDown}
            onPointerMove={onTabPointerMove}
            onPointerUp={onTabPointerEnd}
            onPointerCancel={onTabPointerEnd}
            onClickCapture={onTabClickCapture}
          >
          <div className="flex min-w-max gap-1">
            {tabs.map((tab) => {
              const Icon = tabIcon(tab.kind);
              const active = tab.id === activeTab?.id;
              // Ordinal disambiguates only when 2+ CONTAINER tabs (content: null)
              // of this kind coexist; a lone container tab drops the "1".
              const showOrdinal =
                !tab.content &&
                tabs.filter((other) => !other.content && other.kind === tab.kind).length > 1;
              const child = panelSubAgentSpawns.find((spawn) => spawn.childSessionId === tab.agentSessionId);
              const title = tabLabel(tab, targetById, t, showOrdinal);
              const label = child ? `${child.title} · ${subAgentStatusLabel(child.status, t)} · ${title}` : title;
              const isEphemeral = tab.mode === "ephemeral";
              const movable = canMoveSurfaces && isMovableTabKind(tab.kind);
              return (
                // Layout wrapper only (role="presentation"): the pin/close
                // controls are SIBLINGS of the tab button, never nested inside
                // it — an interactive-in-interactive tree is invalid HTML and an
                // a11y violation. Each is a real <button> with native keyboard
                // activation; being siblings, their clicks don't select the tab.
                <div
                  key={tab.id}
                  role="presentation"
                  data-tab-id={tab.id}
                  data-tab-mode={tab.mode}
                  className={`group flex h-8 min-w-0 items-center gap-1 rounded-md px-2 text-micro transition-colors ${
                    active ? `${SELECTED_ROW_RAISE} text-foreground` : "text-muted-foreground hover:bg-muted/(--opacity-muted) hover:text-foreground"
                  }`}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    data-testid={tab.content ? "chat-side-panel-tab" : tabTestId(tab.kind)}
                    className="flex min-w-0 items-center gap-1 rounded-sm text-inherit focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
                    onClick={() => setActiveTabId(tab.id)}
                    onDoubleClick={() => promoteToPinned(tab.id)}
                    {...(movable ? {
                      draggable: true,
                      onDragStart: (event: React.DragEvent<HTMLButtonElement>) => {
                        event.dataTransfer.setData(SURFACE_DRAG_TYPE, encodeSurfaceDrag({
                          tabId: tab.id,
                          kind: tab.kind as MovableTabKind,
                          from: { side: chatGroupId! },
                        }));
                        event.dataTransfer.effectAllowed = "move";
                      },
                    } : {})}
                  >
                    {tab.kind === "side-chat" && !tab.content ? (
                      // The side chat's status slot: the loader while its turn runs, the warning badge while a card waits
                      // behind this tab.
                      <AgentStatusGlyph
                        mark={<Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                        working={sideChatWorking}
                        badge={sideChatPendingAnswer && !active ? "waiting" : null}
                        testId="chat-side-panel-tab-side-chat-status"
                        workingTestId="chat-side-panel-tab-side-chat-working"
                        badgeTestId="chat-side-panel-tab-side-chat-pending-answer"
                      />
                    ) : tab.kind === "browser" && browserTabFavicon(tab.id) !== null ? (
                      <img src={browserTabFavicon(tab.id) ?? undefined} alt="" className="h-3.5 w-3.5 shrink-0 rounded-sm" data-testid="chat-side-panel-tab-favicon" />
                    ) : (
                      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    )}
                    <span className={`max-w-24 truncate ${isEphemeral ? "italic" : ""}`}>{label}</span>
                    {agentControlledTabIds.has(tab.id) ? (
                      <Bot
                        className="h-3 w-3 shrink-0 text-muted-foreground"
                        role="img"
                        aria-label={t("agentBrowser.controlling")}
                        data-testid="chat-side-panel-tab-agent-controlled"
                      />
                    ) : null}
                    {tab.kind === "terminal" && terminalAttention.has(tab.id) ? (
                      <TerminalAttentionDot testId="chat-side-panel-tab-terminal-attention" message={terminalAttention.get(tab.id)!.message} />
                    ) : null}
                  </button>
                  {tab.kind === "terminal" ? <TerminalFileReviewBadge tabId={tab.id} onOpen={() => { setActiveTabId(tab.id); setTerminalChangesTabId(tab.id); }} /> : null}
                  {isEphemeral ? (
                    <button
                      type="button"
                      aria-label={t("chatPreviewRail.pinTab")}
                      data-testid="chat-side-panel-pin-tab"
                      className="ml-0.5 rounded p-0.5 hover:bg-background/(--opacity-muted) focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
                      onClick={() => promoteToPinned(tab.id)}
                    >
                      <Pin className="h-3 w-3" />
                    </button>
                  ) : null}
                  {movable ? (
                    <button
                      type="button"
                      aria-label={t("mainPanels.moveToMain")}
                      title={t("mainPanels.moveToMain")}
                      data-testid="chat-side-panel-move-to-main"
                      className="ml-0.5 rounded p-0.5 hover:bg-background/(--opacity-muted) focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
                      onClick={() => surfaceMoves!.tabToMain(chatGroupId!, tab.id)}
                    >
                      <PanelLeftOpen className="h-3 w-3" />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    aria-label={t("chatPreviewRail.closeTab")}
                    className="ml-0.5 rounded p-0.5 hover:bg-background/(--opacity-muted) focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
                    onClick={() => closeWorkspaceTab(tab.id)}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>
          </div>
          <div className="flex shrink-0 items-center gap-1 border-l pl-2" data-testid="chat-side-panel-tab-actions">
            <WorkspaceLauncherMenu onOpen={addTab} />
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  data-testid="chat-side-panel-close"
                  aria-label={t("chatPreviewRail.close")}
                  onClick={onClose}
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t("chatPreviewRail.close")}</TooltipContent>
            </Tooltip>
          </div>
    </div>
  );

  return (
    <WorkPanelCard
      testId={TEST_IDS.chatSidePanel}
      className={className}
      width={width}
      minWidth={minWidth}
      maxWidth={maxWidth}
      onWidthChange={onWidthChange}
      onWidthCommit={onWidthCommit}
      {...(resizeElementRef ? { resizeElementRef } : {})}
      splitterTestId="chat-side-panel-width-splitter"
    >
      <div
        data-testid="chat-preview-rail"
        className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden"
      >
        {frontSurface ? (
          <GuideCue lesson={frontSurface.kind === "terminal" ? "terminal-tab-v1" : "browser-tab-v1"} shown={visible}
            surfaceKey={frontSurface.tabId} />
        ) : null}
        {tabStripContent}

        <div className="relative min-h-0 flex-1 overflow-hidden" data-active-tab-kind={activeTab?.kind} data-active-tab-mode={activeTab?.mode}>
          {activeTab == null ? (
            <WorkspaceLauncher
              onOpen={addTab}
              visitedSites={browserTargets.length > 0 ? (
                <VisitedSites
                  api={api}
                  targets={browserTargets}
                  {...(pendingApprovals === undefined ? {} : { pendingApprovals })}
                  onOpen={(target) => workspaceTabs.openInEphemeral(
                    target.kind === "url"
                      ? { source: "browser", url: target.url }
                      : { source: "preview", targetId: target.id },
                  )}
                />
              ) : null}
              onOpenActivityTab={() => ensureContainerTab("activity")}
              activity={activity}
              onOpenActivityItem={onOpenActivityItem}
              onOpenActivityItemPinned={onOpenActivityItemPinned}
              onOpenActivityItemInSystemApp={onOpenActivityItemInSystemApp}
            />
          ) : pageTabs.includes(activeTab) ? (
            // Drawn below, where every page tab stays mounted.
            null
          ) : activeTab.content ? (
            <ContentTabView api={api} sessionId={sessionId} visible={visible} tab={activeTab} targetById={targetById} composerGroupId={chatGroupId}
              manualUrl={browserUrlByTab[activeTab.id] ?? null} onBrowserUrlChange={setBrowserTabUrl} />
          ) : activeTab.kind === "file-browser" ? (
            <FileBrowserWorkspace
              key={sessionId}
              api={api}
              sessionId={sessionId}
              visible={visible}
              files={files}
              changes={changes}
              revealRequest={revealRequest}
              onReference={onReference}
              onFileReference={onFileReference}
              targetById={targetById}
              selectedId={selectedId}
              onSelect={onSelect}
            />
          ) : activeTab.kind === "browser" ? (
            <>
              <GuideShownMark milestone="tool-tab" shown={visible} />
              <BrowserWorkspace
                api={api}
                visible={visible}
                composerGroupId={chatGroupId}
                tabId={activeTab.id}
                targets={browserTargets}
                manualUrl={browserUrlByTab[activeTab.id] ?? null}
                onManualUrlChange={setBrowserTabUrl}
              />
            </>
          ) : activeTab.kind === "terminal" ? (
            <SidePanelTerminal
              api={api}
              tabId={activeTab.id}
              tabLabel={`${t(tabLabelKey(activeTab.kind))} ${activeTab.ordinal}`}
              visible={visible}
              showChanges={terminalChangesTabId === activeTab.id}
              onShowChanges={(show) => setTerminalChangesTabId(show ? activeTab.id : null)}
              onCloseTab={() => closeWorkspaceTab(activeTab.id)}
              onOpenLink={workspaceTabs.openBrowserTab}
              {...(onAttachText ? { onAttachText } : {})}
            />
          ) : activeTab.kind === "subagent" ? (
            <SubAgentViewer
              api={api}
              visible={visible}
              {...(sessionId ? { parentSessionId: sessionId } : {})}
              sideChatSessionId={sideChatSessionId}
              subAgentSpawns={panelSubAgentSpawns}
            />
          ) : activeTab.kind === "activity" ? (
            <ToolActivityWorkspace activity={activity} />
          ) : activeTab.kind === "side-chat" ? (
            // Drawn below, where it stays mounted across tab switches.
            null
          ) : (
            <PreviewWorkspace api={api} sessionId={sessionId} visible={visible} targets={previewTargets} selectedId={selectedId} onSelect={onSelect} />
          )}
          {pageTabs.map((tab) => {
            // Every PAGE tab (one url: the agent's tabs, pages opened from the
            // activity; or a page the conversation made) stays MOUNTED, the visible one in place and the
            // others hidden beneath it: unmounting a <webview> destroys its page,
            // and an agent working in a background tab would lose its state on
            // every tab switch. Hidden with visibility (not display:none) so the
            // guest keeps a size. The browser launcher tab follows the panel's
            // shared selection, so it still mounts only while shown.
            const shown = tab.id === activeTab?.id;
            return (
              <div
                key={tab.id}
                className={shown ? "flex h-full min-h-0 w-full min-w-0 flex-col" : "pointer-events-none invisible absolute inset-0"}
                aria-hidden={shown ? undefined : true}
                data-testid="chat-side-panel-browser-tab-host"
                data-tab-id={tab.id}
              >
                <div className="min-h-0 flex-1">
                  <ContentTabView api={api} sessionId={sessionId} visible={shown && visible} tab={tab} targetById={targetById} composerGroupId={chatGroupId}
                    manualUrl={browserUrlByTab[tab.id] ?? null} onBrowserUrlChange={setBrowserTabUrl} />
                </div>
              </div>
            );
          })}
          {sideChatMounted ? (
            // Side chat — a second, independently-streaming chat session driven
            // by a dedicated ConversationLoop in main. The view subscribes to the
            // DEDICATED side-chat IPC channel, fully isolated from the main chat.
            // `contents` while its tab is up so the wrapper adds no box; hidden,
            // not unmounted, while another tab is (see `sideChatMounted`).
            <div className={sideChatActive ? "contents" : "hidden"} data-testid="chat-side-panel-side-chat-host">
              <SideChatView
                api={api}
                openRequest={sideChatOpenRequest}
                onSessionsChanged={onSessionsChanged}
                shown={sideChatActive && visible}
                onSessionIdChange={handleSideChatSession}
                onSessionClaim={handleSideChatClaim}
                targetChip={<ActiveSurfaceChip />}
                {...(chatGroupId !== undefined ? { chatGroupId } : {})}
              />
            </div>
          ) : null}
        </div>
      </div>
    </WorkPanelCard>
  );
}
