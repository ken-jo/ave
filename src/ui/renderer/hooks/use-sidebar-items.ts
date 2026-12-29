import { useEffect, useMemo, useReducer } from "react";
import type { BrowserSessionActor, BrowserTabsApi, SessionTabBindingsState } from "../../../shared/browser-surface.js";
import { useBrowserControlState } from "../preview/agent-browser-bridge.js";
import { guestFaviconSource } from "../preview/favicon-source.js";
import { isToolMainSurface, type MainSurface, type ToolMainSurface } from "../preview/main-surfaces.js";
import { subscribeMainLayoutChange } from "../preview/main-layout-restore.js";
import { getSideTabsSink } from "../preview/surface-moves.js";
import { parkedPanels, subscribeParkedPanels } from "../preview/conversation-panels.js";
import type { SavedSurface } from "../../../shared/main-layout.js";
import { subscribeWebSurfaces, subscribeWebSurfaceLocations, webSurfaceFavicon, webSurfaceLocation } from "../preview/web-surfaces.js";
import { useSessionTabBindings } from "../preview/session-browser-tabs.js";

/** A terminal or web surface in the main area, or a side tab. A side tab has no project of its own: it belongs to the
 * conversation whose work panel holds it. */
export interface SidebarSurface extends Omit<ToolMainSurface, "projectRoot"> {
  projectRoot?: string;
  title?: string;
  /** Main-owned binding membership, independent of the surface creator. */
  boundSessionIds: readonly string[];
  sessionId?: string;
  /** The agent session that created the surface (main's durable owner); absent for one the user opened. The tree nests the
   * surface under it (`surfaceParentSessionId`). */
  creator?: BrowserSessionActor;
  /** The conversation whose work panel holds this side tab, shown in a pane or parked (`conversation-panels.ts`); absent
   * for a main-area surface. The tree nests a panel tab under it when the tab has no listed creator. */
  panelOwner?: string;
  faviconDataUrl: string | null;
}

/** Creator ownership, or its listed parent, takes precedence over pane membership. */
function sidebarBoundSessionId(owner: BrowserSessionActor | null | undefined, boundSessionIds: readonly string[], sessionIds: Pick<ReadonlySet<string>, "has">): string | undefined {
  if (owner?.directParentSessionId && !sessionIds.has(owner.sessionId) && sessionIds.has(owner.directParentSessionId)) return owner.directParentSessionId;
  return owner?.sessionId ?? boundSessionIds[0];
}

function indexBindings(state: SessionTabBindingsState | null) {
  const browser = new Map<string, string[]>();
  const terminal = new Map<string, string[]>();
  const add = (index: Map<string, string[]>, tabId: string, sessionId: string) => {
    const ids = index.get(tabId);
    if (ids) ids.push(sessionId);
    else index.set(tabId, [sessionId]);
  };
  for (const binding of state?.bindings ?? []) {
    for (const id of binding.browserTabIds) add(browser, id, binding.sessionId);
    for (const id of binding.terminalTabIds) add(terminal, id, binding.sessionId);
  }
  return { browser, terminal, creators: new Map(state?.creators?.map(({ tabId, owner }) => [tabId, owner])) };
}

const noSurfaces: SidebarSurface[] = [];

/** Read the existing surface stores, guest metadata and main-owned session bindings. */
export function useSidebarItems(mainSurfaces: readonly MainSurface[], chatGroupIds: readonly string[], browserTabs: BrowserTabsApi | undefined, sessionIds: Pick<ReadonlySet<string>, "has">): { surfaces: SidebarSurface[]; bindingsLoaded: boolean } {
  const [, refresh] = useReducer((revision: number) => revision + 1, 0);
  const bindings = useSessionTabBindings(browserTabs);
  useEffect(() => {
    const unsubscribeLayout = subscribeMainLayoutChange(refresh);
    const unsubscribeLocations = subscribeWebSurfaceLocations(refresh);
    const unsubscribeSurfaces = subscribeWebSurfaces(refresh);
    const unsubscribePanels = subscribeParkedPanels(refresh);
    return () => { unsubscribeLayout(); unsubscribeLocations(); unsubscribeSurfaces(); unsubscribePanels(); };
  }, []);
  const control = useBrowserControlState();
  const browsers = useMemo(() => new Map(control.tabs.map((tab) => [tab.rendererTabId, tab])), [control.tabs]);
  const index = useMemo(() => indexBindings(bindings), [bindings]);
  const surfaces = new Map<string, SidebarSurface>();
  // Folder views have no project-tree row: the rail's folder launcher opens one, and a pane shows it.
  // Side tabs are listed with the conversation whose panel holds them: the one a pane shows, or a parked panel's.
  const panelTabs: { surface: SavedSurface; owner: string | null }[] = [
    ...chatGroupIds.flatMap((id) => {
      const sink = getSideTabsSink(id);
      const owner = sink?.owner() ?? null;
      return (sink?.snapshot() ?? []).map((surface) => ({ surface, owner }));
    }),
    ...[...parkedPanels()].flatMap(([owner, panel]) => panel.tabs.map((surface) => ({ surface, owner }))),
  ];
  const panelOwnerOf = new Map(panelTabs.flatMap(({ surface, owner }) => owner ? [[surface.tabId, owner] as const] : []));
  const existing = [...mainSurfaces.filter(isToolMainSurface), ...panelTabs.map(({ surface }) => surface)];
  for (const surface of existing) {
    const browser = surface.kind === "browser" ? browsers.get(surface.tabId) : undefined;
    const boundSessionIds = (surface.kind === "browser" ? index.browser : index.terminal).get(surface.tabId) ?? [];
    const creator = index.creators.get(surface.tabId) ?? browser?.owner;
    const panelOwner = panelOwnerOf.get(surface.tabId);
    const sessionId = sidebarBoundSessionId(browser?.owner, boundSessionIds, sessionIds) ?? panelOwner;
    const url = surface.kind === "browser" ? webSurfaceLocation(surface.tabId) ?? browser?.url ?? surface.url : surface.url;
    surfaces.set(surface.tabId, {
      ...surface,
      boundSessionIds,
      url,
      ...(browser ? { title: browser.title } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(creator ? { creator } : {}),
      ...(panelOwner ? { panelOwner } : {}),
      faviconDataUrl: guestFaviconSource(webSurfaceFavicon(surface.tabId)),
    });
  }
  return { surfaces: surfaces.size ? [...surfaces.values()] : noSurfaces, bindingsLoaded: bindings !== null };
}
