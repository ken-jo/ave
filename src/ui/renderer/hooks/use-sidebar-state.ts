import { useCallback, useEffect, useRef, useState } from "react";
import type { AveApi } from "../types.js";
import { isSidebarState, type SidebarState } from "../../../shared/sidebar-state.js";
import { MAIN_WINDOW_MIN_WIDTH } from "../../../shared/shell-geometry.js";

/**
 * Persist explicit visibility choices while leaving an unchosen sidebar responsive to the window width. `narrow` is true while
 * the list cannot be pushed beside readable content: an unchosen sidebar then folds to the rail rather than opening as an
 * overlay over content nobody asked to cover. An explicit "expanded" still overlays there (case 28).
 */
export function useSidebarState(api: AveApi, shellWidth: number, narrow: boolean) {
  const [chosenState, setChosenState] = useState<SidebarState>();
  const chosenStateRef = useRef<SidebarState | undefined>(undefined);
  const selectedRef = useRef(false);
  // The launch's state is restoring until the saved one has been read and applied, and through the commit that applies it:
  // a fold or unfold in that time is the saved layout arriving, not the user's, so it does not animate (Motion R2).
  const [read, setRead] = useState(false);
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (read) setSettled(true);
  }, [read]);

  useEffect(() => {
    let cancelled = false;
    void api.getSettings().then((settings) => {
      if (cancelled || selectedRef.current) return;
      const value = settings?.system?.sidebarState;
      if (!isSidebarState(value)) return;
      chosenStateRef.current = value;
      setChosenState(value);
    }).catch(() => {
      // Keep the width-dependent default until the user makes an explicit choice.
    }).finally(() => {
      if (!cancelled) setRead(true);
    });
    return () => { cancelled = true; };
  }, [api]);

  const setSidebarState = useCallback((value: SidebarState) => {
    if (chosenStateRef.current === value) return;
    selectedRef.current = true;
    chosenStateRef.current = value;
    setRead(true);
    setSettled(true);
    setChosenState(value);
    void api.updateSettings({ system: { sidebarState: value } }).catch(() => {
      // Keep the local choice if persistence is temporarily unavailable.
    });
  }, [api]);

  const sidebarState = chosenState ?? (shellWidth <= MAIN_WINDOW_MIN_WIDTH ? "hidden" : narrow ? "rail" : "expanded");
  return { sidebarState, setSidebarState, restoring: !settled };
}
