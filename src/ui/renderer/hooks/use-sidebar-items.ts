import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useReducer, useRef } from "react";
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
const unbound: readonly string[] = [];

function sameSurface(a: SidebarSurface, b: SidebarSurface) {
  return a.tabId === b.tabId && a.kind === b.kind && a.ordinal === b.ordinal
    && a.url === b.url && a.cwd === b.cwd && a.projectRoot === b.projectRoot && a.folder === b.folder
    && a.agentRequestId === b.agentRequestId && a.title === b.title && a.faviconDataUrl === b.faviconDataUrl
    && a.sessionId === b.sessionId && a.panelOwner === b.panelOwner
    && a.creator?.sessionId === b.creator?.sessionId && a.creator?.directParentSessionId === b.creator?.directParentSessionId
    && (a.boundSessionIds === b.boundSessionIds || (a.boundSessionIds.length === b.boundSessionIds.length
      && a.boundSessionIds.every((id, i) => id === b.boundSessionIds[i])));
}

/** Read the existing surface stores, guest metadata and main-owned session bindings. */
export function useSidebarItems(mainSurfaces: readonly MainSurface[], chatGroupIds: readonly string[], browserTabs: BrowserTabsApi | undefined, sessionIds: Pick<ReadonlySet<string>, "has">): { surfaces: SidebarSurface[]; bindingsLoaded: boolean } {
  const [, refresh] = useReducer((revision: number) => revision + 1, 0);
  const bindings = useSessionTabBindings(browserTabs);
  const control = useBrowserControlState();
  const browsers = useMemo(() => new Map(control.tabs.map((tab) => [tab.rendererTabId, tab])), [control.tabs]);
  const index = useMemo(() => indexBindings(bindings), [bindings]);
  const previous = useRef(noSurfaces);
  function read() {
    const surfaces = new Map<string, SidebarSurface>();
    const add = (surface: ToolMainSurface | SavedSurface, owner?: string | null) => {
      const browser = surface.kind === "browser" ? browsers.get(surface.tabId) : undefined;
      const boundSessionIds = (surface.kind === "browser" ? index.browser : index.terminal).get(surface.tabId) ?? unbound;
      const creator = index.creators.get(surface.tabId) ?? browser?.owner;
      const panelOwner = owner || surfaces.get(surface.tabId)?.panelOwner;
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
    };
    for (const surface of mainSurfaces) if (isToolMainSurface(surface)) add(surface);
    for (const id of chatGroupIds) {
      const sink = getSideTabsSink(id);
      if (!sink) continue;
      const owner = sink.owner();
      for (const tab of sink.snapshot()) add(tab, owner);
    }
    for (const [owner, panel] of parkedPanels()) for (const tab of panel.tabs) add(tab, owner);
    if (!surfaces.size) return noSurfaces;

    const prior = previous.current;
    // Keep unchanged rows even when another tab moves between panels.
    for (const row of prior) {
      const candidate = surfaces.get(row.tabId);
      if (candidate && sameSurface(row, candidate)) surfaces.set(row.tabId, row);
    }
    const next = [...surfaces.values()];
    return next.length === prior.length && prior.every((row, i) => next[i] === row) ? prior : next;
  }
  const surfaces = read();
  useLayoutEffect(() => { previous.current = surfaces; }, [surfaces]);
  // Layout and guest events also cover selection, webview nodes and titles
  // that never appear in the sidebar. Refresh only on a visible change.
  const sync = useEffectEvent(() => { if (read() !== surfaces) refresh(); });
  useEffect(() => {
    const subscriptions = [subscribeMainLayoutChange(sync), subscribeWebSurfaceLocations(sync),
      subscribeWebSurfaces(sync), subscribeParkedPanels(sync)];
    sync();
    return () => { for (const unsubscribe of subscriptions) unsubscribe(); };
  }, []);
  return { surfaces, bindingsLoaded: bindings !== null };
}
