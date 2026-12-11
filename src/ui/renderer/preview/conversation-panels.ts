import type { SavedSurface } from "../../../shared/main-layout.js";
import { publishLiveWebTabs } from "./web-surfaces.js";
import type { AdoptedTab } from "./workspace-tabs.js";

/**
 * A conversation's work panel belongs to the conversation, not to the pane showing it (owner decision 2026-12-11: "작업패널
 * 소유는 대화입니다. 칸을따라가는건 오동작임"). A pane's tab store holds only the panel of the conversation it shows; the panels of
 * conversations no pane shows wait here, parked, until a pane shows that conversation again. Parking moves records only: a
 * parked terminal keeps its shell, and a parked page keeps its guest (this registry publishes it as live).
 */
export interface ParkedPanel {
  /** The panel's terminals and pages, in tab order. */
  tabs: SavedSurface[];
  /** The store records the tabs left, for a panel parked in this window: a pane taking it back keeps each tab as it was. A
   * restored panel has none. */
  records?: readonly AdoptedTab[];
  /** The tab the panel had selected, if it was one of these. */
  activeTabId: string | null;
  /** Whether the panel was open when it was parked; null leaves the pane's panel as it is (a restored panel, whose pane
   * restores its own open state). */
  open: boolean | null;
}

const parked = new Map<string, ParkedPanel>();
/** Deleted conversations, with how to close a tab of theirs: a panel parked for one afterwards is closed, not kept. */
const ended = new Map<string, (tab: SavedSurface) => void>();
const listeners = new Set<() => void>();
const liveSource = Symbol("conversation-panels");

function changed(): void {
  const live = new Set<string>();
  for (const panel of parked.values()) for (const tab of panel.tabs) if (tab.kind === "browser") live.add(tab.tabId);
  publishLiveWebTabs(liveSource, live);
  for (const listener of [...listeners]) listener();
}

/** Park `sessionId`'s panel. A conversation already parked keeps its tabs first. A deleted conversation's panel is closed. */
export function parkPanel(sessionId: string, panel: ParkedPanel): void {
  if (sessionId.length === 0) throw new Error("conversation-panel-unowned: a panel is parked under no conversation");
  if (panel.tabs.length === 0) return;
  const close = ended.get(sessionId);
  if (close) {
    for (const tab of panel.tabs) close(tab);
    return;
  }
  const existing = parked.get(sessionId);
  const tabs = existing ? [...existing.tabs, ...panel.tabs.filter((tab) => !existing.tabs.some((each) => each.tabId === tab.tabId))] : [...panel.tabs];
  const records = [...(existing?.records ?? []), ...(panel.records ?? [])];
  parked.set(sessionId, {
    tabs,
    ...(records.length > 0 ? { records } : {}),
    activeTabId: panel.activeTabId ?? existing?.activeTabId ?? null,
    open: panel.open ?? existing?.open ?? null,
  });
  changed();
}

/** Hand `sessionId`'s parked panel to the pane that now shows it; undefined when it has none. */
export function takeParkedPanel(sessionId: string): ParkedPanel | undefined {
  const panel = parked.get(sessionId);
  if (!panel) return undefined;
  parked.delete(sessionId);
  changed();
  return panel;
}

/** The conversation whose parked panel holds `tabId`. */
export function parkedPanelOwner(tabId: string): string | undefined {
  for (const [sessionId, panel] of parked) if (panel.tabs.some((tab) => tab.tabId === tabId)) return sessionId;
  return undefined;
}

/** Every parked panel, by conversation. */
export function parkedPanels(): ReadonlyMap<string, ParkedPanel> {
  return parked;
}

/** Make `tabId` the selected tab of its parked panel. `reveal` (a sidebar click on it) also opens the panel when it comes back;
 * an agent's select does not. */
export function selectParkedTab(tabId: string, reveal: boolean): boolean {
  const owner = parkedPanelOwner(tabId);
  const panel = owner === undefined ? undefined : parked.get(owner);
  if (owner === undefined || !panel) return false;
  parked.set(owner, { ...panel, activeTabId: tabId, open: reveal ? true : panel.open });
  changed();
  return true;
}

/** Take `tabId` out of its parked panel (it was closed); the tab, or undefined when no panel holds it. */
export function removeParkedTab(tabId: string): SavedSurface | undefined {
  const owner = parkedPanelOwner(tabId);
  const panel = owner === undefined ? undefined : parked.get(owner);
  if (owner === undefined || !panel) return undefined;
  const tab = panel.tabs.find((each) => each.tabId === tabId);
  const tabs = panel.tabs.filter((each) => each.tabId !== tabId);
  if (tabs.length === 0) parked.delete(owner);
  else parked.set(owner, { ...panel, tabs, activeTabId: panel.activeTabId === tabId ? null : panel.activeTabId });
  changed();
  return tab;
}

/** A deleted conversation's panel closes with it: its parked tabs now, and any a pane parks for it later. An archived
 * conversation keeps its panel parked (it can be shown again). */
export function endConversationPanel(sessionId: string, close: (tab: SavedSurface) => void): void {
  ended.set(sessionId, close);
  const panel = parked.get(sessionId);
  if (!panel) return;
  parked.delete(sessionId);
  changed();
  for (const tab of panel.tabs) close(tab);
}

export function subscribeParkedPanels(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test-only. */
export function resetConversationPanelsForTest(): void {
  parked.clear();
  ended.clear();
  publishLiveWebTabs(liveSource, new Set());
}
