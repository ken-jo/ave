import { useEffect, useRef, useState } from "react";
import type { AveApi } from "../types.js";
import { isSecondaryMainWindow } from "../utils/main-window-role.js";
import { isSavedTerminalOrPage, parseMainLayout, savedPanelTabs, type MainLayoutLimits, type MainLayoutSnapshot, type SavedSurface } from "../../../shared/main-layout.js";
import { MAIN_CHAT_GROUP_ID, MAX_PANES } from "../../../contract/app-contract.js";
import { leafIds, type PaneNode } from "../components/pane-tree.js";
import type { ViewLocation } from "../utils/view-location.js";
import { VIEW_OF_SURFACE_KIND, isToolMainSurface, type MainSurface } from "../preview/main-surfaces.js";
import { reserveTabIds } from "../preview/workspace-tabs.js";
import { getSideTabsSink } from "../preview/surface-moves.js";
import { parkedPanels, subscribeParkedPanels } from "../preview/conversation-panels.js";
import { subscribeWebSurfaceLocations, webSurfaceLocation } from "../preview/web-surfaces.js";
import {
  emitMainLayoutChange,
  noteRestoredArrivals,
  restorableLayout,
  restoredMainSurface,
  stageRestoredLayout,
  type RestorableLayout,
  subscribeMainLayoutChange,
  assignRestoredSideTabs,
  pendingRestoredSideTabs,
  handOverClosedPanesSideTabs,
  terminalCwd,
} from "../preview/main-layout-restore.js";
import { buildMainLayoutSnapshot, savedFolderOf, savedSurfaceOf } from "../preview/main-layout-snapshot.js";
import { knownSurfaceUsedAt, restoreSurfaceUsedAt } from "../preview/active-surface.js";

/** The window's own limits the stored shape is checked against (see `shared/main-layout.ts`). */
const WINDOW_LAYOUT_LIMITS: MainLayoutLimits = { maxPanes: MAX_PANES, primaryPaneId: MAIN_CHAT_GROUP_ID };

/** How long the layout must hold still before it is written. */
export const MAIN_LAYOUT_SAVE_DELAY_MS = 300;

interface ChatGroupsForLayout {
  tree: PaneNode;
  focusedId: string;
  panelOpenIds: readonly string[];
  thumbnailOpenIds: readonly string[];
  contentById: Readonly<Record<string, ViewLocation>>;
  restore: (layout: {
    tree: PaneNode;
    focusedId: string;
    panelOpenIds: readonly string[];
    thumbnailOpenIds: readonly string[];
    content: Readonly<Record<string, ViewLocation>>;
  }) => void;
}

interface MainSurfacesForLayout {
  surfaces: readonly MainSurface[];
  get: (tabId: string) => MainSurface | undefined;
  adopt: (surface: MainSurface) => void;
}

/** Put a checked layout back: ids reserved, side tabs and terminals staged, panes and surfaces restored. */
function applyLayout(layout: RestorableLayout, chatGroups: ChatGroupsForLayout, mainSurfaces: MainSurfacesForLayout): void {
  // Main surfaces in their saved order, then any shown one the list dropped.
  const shown = Object.values(layout.surfaces);
  const listed = layout.openSurfaces;
  const main = [...listed, ...shown.filter((surface) => !listed.some((each) => each.tabId === surface.tabId))];
  const sideTabs = savedPanelTabs(layout);
  reserveTabIds([...main, ...sideTabs].map((surface) => surface.tabId));
  const terminals = [...main.filter(isSavedTerminalOrPage), ...sideTabs].filter((surface) => surface.kind === "terminal");
  stageRestoredLayout({ panels: layout.panels, sideTabs: layout.sideTabs, terminals });
  noteRestoredArrivals([...main, ...sideTabs].map((surface) => surface.tabId));
  restoreSurfaceUsedAt(main);
  for (const surface of main) mainSurfaces.adopt(restoredMainSurface(surface));
  const content: Record<string, ViewLocation> = {};
  for (const [paneId, surface] of Object.entries(layout.surfaces)) {
    content[paneId] = { view: VIEW_OF_SURFACE_KIND[surface.kind], surface: surface.tabId };
  }
  // The saved tree's nodes have the pane tree's shape; the parser checked them.
  chatGroups.restore({ tree: layout.tree as PaneNode, focusedId: layout.focusedId, panelOpenIds: layout.panelOpenIds, thumbnailOpenIds: layout.thumbnailOpenIds, content });
  // A pane already mounted on a conversation (the main one, at least) gives that conversation its version 2 side tabs now; the
  // rest do when they show one. Each pane then takes its conversation's parked panel.
  for (const paneId of Object.keys(layout.sideTabs)) {
    const owner = getSideTabsSink(paneId)?.owner();
    if (owner) assignRestoredSideTabs(paneId, owner);
  }
}

/** Each conversation's panel tabs (the panes showing one, appended when two show the same, and the parked panels), and the
 * tabs still waiting for a pane's first conversation: restored version 2 tabs and those a pane holds while it shows none. */
export function panelTabsOf(paneIds: readonly string[]): { panels: Record<string, SavedSurface[]>; waiting: Record<string, SavedSurface[]> } {
  const panels: Record<string, SavedSurface[]> = {};
  const waiting: Record<string, SavedSurface[]> = { ...pendingRestoredSideTabs() };
  for (const paneId of paneIds) {
    const sink = getSideTabsSink(paneId);
    const owner = sink?.owner();
    const tabs = sink?.snapshot() ?? [];
    if (tabs.length === 0) continue;
    if (owner) panels[owner] = [...(panels[owner] ?? []), ...tabs];
    else waiting[paneId] = [...(waiting[paneId] ?? []), ...tabs];
  }
  for (const [owner, panel] of parkedPanels()) panels[owner] = [...(panels[owner] ?? []), ...panel.tabs];
  return { panels, waiting };
}

/** Validate before restore/save and wait for restoration before writing defaults; invalid snapshots are reported without
 * persistence. */
export function useMainLayout(api: AveApi, chatGroups: ChatGroupsForLayout, mainSurfaces: MainSurfacesForLayout): { hydrated: boolean } {
  // The saved layout is the primary window's (`shared/main-window-role.ts`):
  // two windows restoring one layout would both claim its terminal ids, and
  // both saving it would overwrite each other. A secondary window starts in
  // the default layout and keeps its own unsaved.
  const [ownsLayout] = useState(() => !isSecondaryMainWindow());
  const [settled, setSettled] = useState(false);
  // The restore attempt is over, whether it restored, fell back to the default or kept an unrestorable layout unsaved.
  const [restoreDone, setRestoreDone] = useState(false);
  const chatGroupsRef = useRef(chatGroups);
  chatGroupsRef.current = chatGroups;
  const mainSurfacesRef = useRef(mainSurfaces);
  mainSurfacesRef.current = mainSurfaces;

  useEffect(() => {
    if (!ownsLayout) return undefined;
    let cancelled = false;
    void api
      .getSettings()
      .then(async (settings) => {
        if (cancelled) return true;
        const raw = (settings?.system as { mainLayout?: unknown } | undefined)?.mainLayout;
        if (raw === undefined) return true;
        const parsed = parseMainLayout(raw, WINDOW_LAYOUT_LIMITS);
        if (!parsed.ok) {
          console.warn(`[main-layout] saved layout refused: ${parsed.reason}; starting in the default layout`);
          return true;
        }
        // Surfaces restore only into projects that are still open, so the live root list is needed first.
        const roots = await window.ave?.workspace?.listRoots?.();
        if (cancelled) return true;
        if (!roots?.ok) {
          // Without the list no surface can be placed in its project. Restore nothing and save nothing this launch, so
          // the saved layout survives for the next one.
          console.error(`[main-layout] the project list could not be read (${roots?.error ?? "unavailable"}); the saved layout is kept but not restored`);
          return false;
        }
        const live = [...(roots.defaultRoot ? [roots.defaultRoot] : []), ...(roots.roots ?? []).map((root) => root.path)];
        const { layout, dropped } = restorableLayout(parsed.layout, live);
        for (const reason of dropped) console.warn(`[main-layout] not restoring ${reason}`);
        applyLayout(layout, chatGroupsRef.current, mainSurfacesRef.current);
        return true;
      })
      .catch((err: unknown) => {
        console.warn("[main-layout] the saved layout could not be read; starting in the default layout", err);
        return true;
      })
      .then((settle) => {
        if (cancelled) return;
        if (settle) setSettled(true);
        setRestoreDone(true);
      });
    return () => {
      cancelled = true;
    };
  }, [api, ownsLayout]);

  const lastWrittenRef = useRef<string | null>(null);
  useEffect(() => {
    if (!settled) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const current = (): MainLayoutSnapshot => {
      const groups = chatGroupsRef.current;
      const surfaces = mainSurfacesRef.current;
      const panelsAndWaiting = panelTabsOf(leafIds(groups.tree));
      const snapshot = buildMainLayoutSnapshot({
        tree: groups.tree,
        focusedId: groups.focusedId,
        panelOpenIds: groups.panelOpenIds,
        thumbnailOpenIds: groups.thumbnailOpenIds,
        contentById: groups.contentById,
        surfaceOf: (tabId) => {
          const surface = surfaces.get(tabId);
          if (!surface) return null;
          if (!isToolMainSurface(surface)) return savedFolderOf(surface);
          const saved = savedSurfaceOf(
            surface,
            surface.kind === "terminal" ? terminalCwd(tabId) ?? surface.cwd ?? null : null,
            surface.kind === "browser" ? webSurfaceLocation(tabId) ?? surface.url : null,
          );
          const usedAt = knownSurfaceUsedAt(tabId);
          return { ...saved, projectRoot: surface.projectRoot, ...(usedAt !== undefined && usedAt >= 0 ? { usedAt } : {}) };
        },
        panels: () => panelsAndWaiting.panels,
        pendingSideTabs: panelsAndWaiting.waiting,
        openSurfaceIds: surfaces.surfaces.map((surface) => surface.tabId),
      });
      return snapshot;
    };
    // What the window holds as the restore settles is what is already saved (or the default, which needs no saving): only a
    // change after it is written.
    if (lastWrittenRef.current === null) lastWrittenRef.current = JSON.stringify(current());
    const write = () => {
      timer = null;
      const snapshot = current();
      const checked = parseMainLayout(snapshot, WINDOW_LAYOUT_LIMITS);
      if (!checked.ok) {
        console.error(`[main-layout] not saving a layout that breaks its own rules: ${checked.reason}`);
        return;
      }
      const json = JSON.stringify(snapshot);
      if (json === lastWrittenRef.current) return;
      lastWrittenRef.current = json;
      void api.updateSettings({ system: { mainLayout: snapshot } });
    };
    const schedule = () => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(write, MAIN_LAYOUT_SAVE_DELAY_MS);
    };
    // A change still waiting out the delay is written as the window goes away
    // (quit, close, reload) rather than dropped. The settings write is an IPC
    // send, so it leaves before the page does; a process killed outright can
    // still lose the last change inside the delay.
    const flush = () => {
      if (timer === null) return;
      clearTimeout(timer);
      write();
    };
    const offChange = subscribeMainLayoutChange(schedule);
    const offLocations = subscribeWebSurfaceLocations(schedule);
    const offPanels = subscribeParkedPanels(schedule);
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      if (timer !== null) clearTimeout(timer);
      offChange();
      offLocations();
      offPanels();
    };
  }, [settled, api]);

  // A pane that closed before showing a conversation gives its waiting restored tabs to the window as top-level surfaces.
  useEffect(() => {
    if (!settled) return;
    handOverClosedPanesSideTabs(leafIds(chatGroups.tree));
  }, [settled, chatGroups.tree]);

  // The window's own layout state changing is a change to save.
  useEffect(() => {
    if (settled) emitMainLayoutChange();
  }, [settled, chatGroups.tree, chatGroups.focusedId, chatGroups.panelOpenIds, chatGroups.thumbnailOpenIds, chatGroups.contentById, mainSurfaces.surfaces]);

  // A secondary window restores nothing, so it is hydrated from the start.
  return { hydrated: !ownsLayout || restoreDone };
}
