import { useCallback, useEffect, useRef, useState } from "react";
import { isIpcErrorResult, type AveApi } from "../types.js";
import { normalizeSettingsTab, type SettingsTab } from "../../../shared/settings-tabs.js";
import { usePrefersReducedMotion } from "../../../components/ui/motion/use-prefers-reduced-motion.js";

export interface UseSettingsTabResult {
  /** Which settings page the inline panel is on. */
  settingsTab: SettingsTab;
  /** Set it — persists immediately, as a durable setting. */
  setSettingsTab: (tab: string) => void;
  /**
   * How many times THIS hook has applied the stored page. Monotonic, and read
   * the same way as `useActiveView.restoresApplied`: the tab is the other half
   * of the window's location, so a restore that lands here has to be
   * distinguishable from a user opening a settings page too.
   */
  restoresApplied: number;
}

/**
 * The settings panel's page, persisted alongside `activeView`.
 *
 * Restoring the location without this is a half-restore: someone who quits on
 * Settings → Permissions would come back to Settings → Model and read it as the
 * app losing their place. Both writers go through `normalizeSettingsTab`, which
 * also folds retired tab ids onto their replacements, so a value persisted by
 * an older build stays meaningful.
 */
export function useSettingsTab(api: AveApi): UseSettingsTabResult {
  const [settingsTab, setSettingsTabState] = useState<SettingsTab>(() =>
    normalizeSettingsTab(undefined),
  );
  // A ref, not state: this setter stands in for a `useState` setter at call sites whose dep arrays omit it, so its identity
  // must never change.
  const hydratedRef = useRef(false);
  // Radix reports one click twice (mousedown, then focus under automatic activation), and reselecting the open tab reports
  // it again: neither is a change to save. A pick is compared with the tab in flight, else the tab main last confirmed stored.
  const storedRef = useRef<SettingsTab | undefined>(undefined);
  const pendingRef = useRef<{ request: number; tab: SettingsTab; repicked: boolean } | undefined>(undefined);
  const requestRef = useRef(0);
  const [restoresApplied, setRestoresApplied] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void api
      .getSettings()
      .then((settings) => {
        if (cancelled) return;
        const stored = settings?.system?.settingsTab;
        if (stored === undefined) return;
        storedRef.current = normalizeSettingsTab(stored);
        setSettingsTabState(storedRef.current);
        setRestoresApplied((applied) => applied + 1);
      })
      .catch(() => {
        // Non-fatal: the default tab is a valid place to land.
      })
      .finally(() => {
        if (!cancelled) hydratedRef.current = true;
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  // Another window, or a reset, can change the stored tab; a pick of the tab this window last stored is then a real change.
  useEffect(() => {
    if (typeof api.onSettingsUpdated !== "function") return;
    return api.onSettingsUpdated((settings) => {
      const stored = settings?.system?.settingsTab;
      if (stored !== undefined) storedRef.current = normalizeSettingsTab(stored);
    });
  }, [api]);

  const setSettingsTab = useCallback(
    (tab: string) => {
      const normalized = normalizeSettingsTab(tab);
      setSettingsTabState(normalized);
      // Guard against persisting the seed back before the initial read resolves.
      if (!hydratedRef.current) return;
      const pending = pendingRef.current;
      if (pending !== undefined && normalized === pending.tab) {
        pending.repicked = true;
        return;
      }
      if (pending === undefined && normalized === storedRef.current) return;
      const send = (target: SettingsTab) => {
        const request = ++requestRef.current;
        pendingRef.current = { request, tab: target, repicked: false };
        const settle = (saved: boolean) => {
          const current = pendingRef.current;
          if (saved) storedRef.current = target;
          if (current?.request !== request) return;
          pendingRef.current = undefined;
          // A pick absorbed while this save was in flight would have been sent on its own; send it now that the save failed.
          if (!saved && current.repicked) send(target);
        };
        void api.updateSettings({ system: { settingsTab: target } }).then((result) => settle(!isIpcErrorResult(result)), () => settle(false));
      };
      send(normalized);
    },
    [api],
  );

  return { settingsTab, setSettingsTab, restoresApplied };
}

/** How long the arrival ring stays on the section a deep link named. Long enough to be found by an eye that was reading a
 * banner a moment ago, short enough that it cannot be mistaken for a selected state. */
const SETTINGS_SECTION_ARRIVAL_MS = 1500;

/** The class `src/styles.css` draws the arrival ring with. */
export const SETTINGS_SECTION_ARRIVAL_CLASS = "ave-settings-section-arrival";

/** Section arrivals are one-shot events; separate target consumption from ring cleanup so onApplied cannot remove the ring
 * immediately. */
export function useSettingsSectionArrival(
  section: string | null,
  onApplied: () => void,
  { root = null, requireVisibility = false }: { root?: HTMLElement | null; requireVisibility?: boolean } = {},
): void {
  const [ringed, setRinged] = useState<HTMLElement | null>(null);
  const reducedMotion = usePrefersReducedMotion();

  // Read through a ref, not a dependency. Arrival is one event: re-running the effect because the OS toggle flipped would
  // scroll and re-ring a section the user navigated away from reading minutes ago.
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;

  useEffect(() => {
    if (section === null) return;
    let observer: IntersectionObserver | undefined;
    // A frame late: the tab body mounts in the same commit that set the target, so the anchor does not exist yet when this
    // effect first runs.
    const frame = requestAnimationFrame(() => {
      const node = (root ?? document).querySelector<HTMLElement>(
        `[data-settings-section="${section}"]`,
      );
      if (node) {
        node.scrollIntoView({
          block: "start",
          behavior: reducedMotionRef.current ? "auto" : "smooth",
        });
        // The scroll already put the section where it belongs; focusing with `preventScroll` moves the keyboard caret there
        // without a second jump.
        node.focus({ preventScroll: true });
        setRinged(node);
      }
      if (requireVisibility && node) {
        observer = new IntersectionObserver((entries) => {
          if (!observer || !node.isConnected || !entries.some((entry) => entry.isIntersecting && entry.intersectionRatio > 0)) return;
          observer.disconnect();
          observer = undefined;
          onApplied();
        }, { threshold: 0.001 });
        observer.observe(node);
        return;
      }
      // An unavailable destination consumes the ordinary deep link.
      if (requireVisibility) return;
      onApplied();
    });
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      observer = undefined;
    };
  }, [section, onApplied, root, requireVisibility]);

  useEffect(() => {
    if (ringed === null) return;
    ringed.classList.add(SETTINGS_SECTION_ARRIVAL_CLASS);
    const timer = setTimeout(() => setRinged(null), SETTINGS_SECTION_ARRIVAL_MS);
    return () => {
      clearTimeout(timer);
      ringed.classList.remove(SETTINGS_SECTION_ARRIVAL_CLASS);
    };
  }, [ringed]);
}
