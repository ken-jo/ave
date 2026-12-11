import { useCallback, useEffect, useRef } from "react";
import type { SavedSurface } from "../../../shared/main-layout.js";
import { parkPanel, subscribeParkedPanels, takeParkedPanel } from "./conversation-panels.js";
import { assignRestoredSideTabs } from "./main-layout-restore.js";
import type { AdoptedTab, WorkspaceTabsStore } from "./workspace-tabs.js";

/** What a pane's panel holds now: its terminals and pages as saved, the selected one, and how many other tabs (files,
 * previews, launchers) stay with the pane. */
export interface PanelContents {
  tabs: SavedSurface[];
  /** The store's records of those tabs, kept whole for the pane that takes the panel back. */
  records: readonly AdoptedTab[];
  activeTabId: string | null;
  otherTabCount: number;
}

/**
 * Keep a pane's work panel on the conversation it shows (owner decision 2026-12-11, `conversation-panels.ts`). When the pane
 * switches from B to A, B's terminals and pages leave the store for B's parked panel and A's parked panel comes in; a pane
 * that closes parks its conversation's panel. Only records move: shells and guests keep running under the same tab ids.
 * Returns the conversation whose panel the store holds.
 */
export function useConversationPanel(args: {
  sessionId: string;
  chatGroupId: string | undefined;
  store: Pick<WorkspaceTabsStore, "releaseTab" | "adoptTab" | "setActiveTabId">;
  contents: () => PanelContents;
  panelOpen: boolean;
  setPanelOpen: (open: boolean) => void;
}): () => string | null {
  const heldRef = useRef<string | null>(null);
  const latest = useRef(args);
  latest.current = args;

  const takeOwnPanel = useCallback(() => {
    const owner = heldRef.current;
    if (owner === null) return;
    const panel = takeParkedPanel(owner);
    if (!panel) return;
    const { store, setPanelOpen } = latest.current;
    for (const tab of panel.tabs) {
      const record = panel.records?.find((each) => each.id === tab.tabId);
      store.adoptTab(record ?? { id: tab.tabId, kind: tab.kind, ordinal: tab.ordinal }, tab.url);
    }
    if (panel.activeTabId !== null && panel.tabs.some((tab) => tab.tabId === panel.activeTabId)) store.setActiveTabId(panel.activeTabId);
    if (panel.open !== null) setPanelOpen(panel.open);
  }, []);

  const { sessionId, chatGroupId } = args;
  useEffect(() => {
    if (sessionId.length === 0) return;
    const previous = heldRef.current;
    // Held before parking: parking notifies every pane, this one included, and it must not take B's panel back.
    heldRef.current = sessionId;
    if (previous !== null && previous !== sessionId) {
      const { store, contents, panelOpen, setPanelOpen } = latest.current;
      const { tabs, records, activeTabId, otherTabCount } = contents();
      for (const tab of tabs) store.releaseTab(tab.tabId);
      // B's panel leaves with B: a panel left with nothing in it closes, unless A brings its own. Decided before parking,
      // which can hand A's panel back to this pane at once.
      if (tabs.length > 0 && otherTabCount === 0) setPanelOpen(false);
      parkPanel(previous, { tabs, records, activeTabId, open: panelOpen });
    }
    if (chatGroupId !== undefined) assignRestoredSideTabs(chatGroupId, sessionId);
    takeOwnPanel();
  }, [sessionId, chatGroupId, takeOwnPanel]);

  // A panel parked for this conversation later (a restore, or the pane that showed it before letting go) comes here.
  useEffect(() => subscribeParkedPanels(takeOwnPanel), [takeOwnPanel]);

  // A pane that closes parks its conversation's panel rather than losing it.
  useEffect(() => () => {
    const owner = heldRef.current;
    if (owner === null) return;
    const { contents, panelOpen } = latest.current;
    const { tabs, records, activeTabId } = contents();
    parkPanel(owner, { tabs, records, activeTabId, open: panelOpen });
  }, []);

  return useCallback(() => heldRef.current, []);
}
