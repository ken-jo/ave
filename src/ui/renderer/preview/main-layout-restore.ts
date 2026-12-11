import { handUnownedPanelTabs, parkPanel, resetConversationPanelsForTest } from "./conversation-panels.js";
import { assignPaneSideTabs, isSavedTerminalOrPage, type MainLayoutSnapshot, type SavedMainSurface, type SavedSurface } from "../../../shared/main-layout.js";
import { projectRootEquals } from "../../../shared/project-identity.js";
import type { MainSurface } from "./main-surfaces.js";

/** Restore pane geometry first and let later-mounted tab stores consume saved surfaces; restored terminals start new shells
 * in saved directories. */

/** A saved main surface this window can put back: a terminal, a page or a folder view. */
export type RestorableSurface = Extract<SavedMainSurface, { kind: "terminal" | "browser" | "folder" }>;

export interface RestorableLayout extends Omit<MainLayoutSnapshot, "surfaces" | "openSurfaces"> {
  surfaces: Record<string, RestorableSurface>;
  openSurfaces: RestorableSurface[];
}

/** The part of a checked layout this window can restore: main surfaces whose project is still open (compared by root
 * identity), of a kind this window shows. Each dropped surface is named with its reason (tab ids only; roots can carry the
 * user's home path). A pane whose surface is dropped shows its conversation. */
export function restorableLayout(layout: MainLayoutSnapshot, liveRoots: readonly string[]): { layout: RestorableLayout; dropped: string[] } {
  const dropped: string[] = [];
  const reasons = new Map<string, string>();
  const keep = (surface: SavedMainSurface): surface is RestorableSurface => {
    let reason: string | null = null;
    if (!liveRoots.some((root) => projectRootEquals(root, surface.projectRoot))) reason = "its project is not open";
    else if (!isSavedTerminalOrPage(surface) && surface.kind !== "folder") reason = `this window does not show ${surface.kind} surfaces`;
    if (reason === null) return true;
    if (!reasons.has(surface.tabId)) {
      reasons.set(surface.tabId, reason);
      dropped.push(`${surface.tabId}: ${reason}`);
    }
    return false;
  };
  const surfaces: Record<string, RestorableSurface> = {};
  const openSurfaces = layout.openSurfaces.filter(keep);
  for (const [paneId, surface] of Object.entries(layout.surfaces)) if (keep(surface)) surfaces[paneId] = surface;
  return { layout: { ...layout, surfaces, openSurfaces }, dropped };
}

/** The live surface a restored one becomes. A folder view comes back on the folder and item it showed. */
export function restoredMainSurface(saved: RestorableSurface): MainSurface {
  const common = { tabId: saved.tabId, ordinal: saved.ordinal, projectRoot: saved.projectRoot };
  return saved.kind === "folder"
    ? { ...common, kind: "folder", url: null, cwd: null, folder: { path: saved.path, selection: saved.selection } }
    : { ...common, kind: saved.kind, url: saved.url, cwd: saved.cwd };
}

const pendingSideTabs = new Map<string, SavedSurface[]>();
const restoredTerminals = new Map<string, string | null>();
const terminalCwds = new Map<string, string>();
/** Surfaces the saved layout put back that the sidebar has not listed yet (see {@link claimRestoredArrival}). */
const restoredArrivals = new Set<string>();
const changeListeners = new Set<() => void>();

/** Hold the restored panels, version 2 pane side tabs and terminals for the views that take them. Each conversation's panel
 * is parked until a pane shows that conversation. Called once per window, before the restored panes render. */
export function stageRestoredLayout(restored: {
  panels: Readonly<Record<string, SavedSurface[]>>;
  sideTabs: Readonly<Record<string, SavedSurface[]>>;
  terminals: Iterable<SavedSurface>;
}): void {
  // Open or closed follows the restored pane's own panel state, so a restored panel parks with neither.
  for (const [sessionId, tabs] of Object.entries(restored.panels)) parkPanel(sessionId, { tabs, activeTabId: null, open: null });
  for (const [groupId, tabs] of Object.entries(restored.sideTabs)) if (tabs.length > 0) pendingSideTabs.set(groupId, tabs);
  for (const terminal of restored.terminals) {
    restoredTerminals.set(terminal.tabId, terminal.cwd);
    if (terminal.cwd) terminalCwds.set(terminal.tabId, terminal.cwd);
  }
}

/** Every surface the saved layout puts back, main and side tabs alike. Each one reaches the sidebar whenever its store takes
 * it (a pane's side tabs only when that pane mounts), after the list the window opened on may already be showing. */
export function noteRestoredArrivals(tabIds: Iterable<string>): void {
  for (const tabId of tabIds) restoredArrivals.add(tabId);
}

/** Whether `tabId` reaching a list now is the restore putting it back, not something opened: true once per restored
 * surface, so the same id arriving again later (closed and reopened, moved) is an ordinary arrival. */
export function claimRestoredArrival(tabId: string): boolean {
  return restoredArrivals.delete(tabId);
}

/** The version 2 migration at run time: once `groupId`'s pane shows a conversation, its restored side tabs become that
 * conversation's panel (parked, for the pane to take). Until then they wait here and are saved back as they were. */
export function assignRestoredSideTabs(groupId: string, sessionId: string): void {
  const tabs = pendingSideTabs.get(groupId);
  if (!tabs) return;
  const { panels, unresolved } = assignPaneSideTabs({ [groupId]: tabs }, () => sessionId);
  if (unresolved[groupId]) return;
  pendingSideTabs.delete(groupId);
  for (const [owner, panelTabs] of Object.entries(panels)) parkPanel(owner, { tabs: panelTabs, activeTabId: null, open: null });
}

/** The waiting version 2 side tabs of panes that closed before showing a conversation (every pane not in `paneIds`) go to the
 * window as top-level surfaces, and wait no more. */
export function handOverClosedPanesSideTabs(paneIds: readonly string[]): void {
  for (const [groupId, tabs] of [...pendingSideTabs]) {
    if (paneIds.includes(groupId)) continue;
    pendingSideTabs.delete(groupId);
    handUnownedPanelTabs(tabs);
  }
}

/** Version 2 side tabs still waiting for their pane's conversation, by pane. */
export function pendingRestoredSideTabs(): Record<string, SavedSurface[]> {
  return Object.fromEntries(pendingSideTabs);
}

/** When `tabId` is a restored terminal, its saved directory (null: none was known) — handed over once, to the view that
 * starts its new shell. */
export function takeRestoredTerminal(tabId: string): { cwd: string | null } | null {
  if (!restoredTerminals.has(tabId)) return null;
  const cwd = restoredTerminals.get(tabId) ?? null;
  restoredTerminals.delete(tabId);
  return { cwd };
}

export function terminalCwd(tabId: string): string | null {
  return terminalCwds.get(tabId) ?? null;
}

/** Something a saved layout records changed; the window's writer saves soon after. */
export function emitMainLayoutChange(): void {
  for (const listener of [...changeListeners]) listener();
}

export function subscribeMainLayoutChange(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

/** Test-only. */
export function resetMainLayoutRestoreForTest(): void {
  pendingSideTabs.clear();
  resetConversationPanelsForTest();
  restoredArrivals.clear();
  restoredTerminals.clear();
  terminalCwds.clear();
}
