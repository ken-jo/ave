import { useEffect, useRef, useState } from "react";
import type { SavedSurface } from "../../../shared/main-layout.js";
import { registerUnownedPanelTabs } from "./conversation-panels.js";
import { publishLiveWebTabs, withdrawLiveWebTabs } from "./web-surfaces.js";

/**
 * Take panel tabs no conversation owns (a pane that closed before showing one) as the user's own top-level surfaces in the
 * default project, where the sidebar lists them at its root. The default project always exists once the project list has
 * loaded; tabs handed over before that wait for it here, their pages kept live. None is closed or dropped.
 */
export function useUnownedPanelTabs(defaultProjectRoot: string | undefined, adopt: (tab: SavedSurface, projectRoot: string) => void): void {
  const waiting = useRef<SavedSurface[]>([]);
  const [liveSource] = useState(() => Symbol("unowned-panel-tabs"));
  // A waiting page is in no store: listed here, its guest stays loaded until the main area adopts it (which lists it at once).
  const publishWaiting = useRef(() => {
    publishLiveWebTabs(liveSource, new Set(waiting.current.filter((tab) => tab.kind === "browser").map((tab) => tab.tabId)));
  });
  const latest = useRef({ defaultProjectRoot, adopt });
  latest.current = { defaultProjectRoot, adopt };

  const flush = useRef(() => {
    const { defaultProjectRoot: root, adopt: take } = latest.current;
    if (!root) return;
    const tabs = waiting.current;
    waiting.current = [];
    for (const tab of tabs) take(tab, root);
    publishWaiting.current();
  });

  useEffect(() => registerUnownedPanelTabs((tabs) => {
    waiting.current = [...waiting.current, ...tabs];
    publishWaiting.current();
    flush.current();
  }), []);
  useEffect(() => () => withdrawLiveWebTabs(liveSource), [liveSource]);

  // The project list loading is when the waiting tabs find their project.
  useEffect(() => {
    if (defaultProjectRoot) flush.current();
  }, [defaultProjectRoot]);
}
