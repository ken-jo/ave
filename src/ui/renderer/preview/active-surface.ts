import { useEffect, useSyncExternalStore } from "react";
import type { AveApi } from "../types.js";

/** Unbound tools use the window's last shown terminal/page; switching back to chat keeps it selected, while bound pane
 * chats use their own surface. */
type ActiveSurfaceKind = "terminal" | "browser";

export interface ActiveSurface {
  kind: ActiveSurfaceKind;
  tabId: string;
  /** "Terminal 2", "Browser 1" — what the tab is called where it sits. */
  label: string;
  /** A terminal's working directory, when its shell has reported one. */
  cwd?: string | null;
}

let active: ActiveSurface | null = null;
const listeners = new Set<() => void>();
/** When each surface was last brought into view, for the sidebar's recency order. Saved with the layout and seeded back on
 * restore (`restoreSurfaceUsedAt`). */
const usedAt = new Map<string, number>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function same(a: ActiveSurface | null, b: ActiveSurface | null): boolean {
  if (a === null || b === null) return a === b;
  return a.kind === b.kind && a.tabId === b.tabId && a.label === b.label && (a.cwd ?? null) === (b.cwd ?? null);
}

/** A terminal or page was brought into view; it becomes the target. */
export function showActiveSurface(surface: ActiveSurface): void {
  if (active?.tabId !== surface.tabId) usedAt.set(surface.tabId, Date.now());
  if (same(active, surface)) return;
  active = surface;
  emit();
}

/** The target's facts changed without anything new being shown (a renamed tab, a reported directory). Only the current
 * target is updated. */
export function updateActiveSurface(surface: ActiveSurface): void {
  if (active?.tabId !== surface.tabId || same(active, surface)) return;
  active = surface;
  emit();
}

/** The user dropped the target. */
export function clearActiveSurface(): void {
  if (active === null) return;
  active = null;
  emit();
}

const closedListeners = new Set<(tabId: string) => void>();

/** A surface was closed; when it was the target, there is none. Every close site calls this, so it is also where a closed
 * surface is announced (its pane chat ends with it). */
export function forgetActiveSurface(tabId: string): void {
  usedAt.delete(tabId);
  if (active?.tabId === tabId) clearActiveSurface();
  for (const listener of [...closedListeners]) listener(tabId);
}

/** Hear of every surface `forgetActiveSurface` is told was closed. */
export function subscribeSurfaceClosed(listener: (tabId: string) => void): () => void {
  closedListeners.add(listener);
  return () => {
    closedListeners.delete(listener);
  };
}

/**
 * When a surface was last brought into view. A surface this launch has not shown yet (one restored from the saved layout,
 * or opened in a side panel's background) counts from the first time anyone asks, so it sorts as new rather than as old: it
 * is open now, and nothing recorded says otherwise.
 */
export function surfaceUsedAt(tabId: string, now: number = Date.now()): number {
  const known = usedAt.get(tabId);
  if (known !== undefined) return known;
  usedAt.set(tabId, now);
  return now;
}

const usedListeners = new Set<() => void>();
let usedRevision = 0;

/** An agent began acting in a terminal or page (an agent-driven browser action, an agent command in a terminal): it counts as
 * used now, so a surface the user opened and an agent then works in rises in the list as a shown one does. */
export function noteAgentUsedSurface(tabId: string, now: number = Date.now()): void {
  usedAt.set(tabId, now);
  usedRevision += 1;
  for (const listener of [...usedListeners]) listener();
}

function subscribeSurfaceUsed(listener: () => void): () => void {
  usedListeners.add(listener);
  return () => {
    usedListeners.delete(listener);
  };
}

/** Re-render on each `noteAgentUsedSurface`; the times themselves are read with `surfaceUsedAt`. */
export function useSurfaceUsedRevision(): number {
  return useSyncExternalStore(subscribeSurfaceUsed, () => usedRevision);
}

/** The recorded time, if any, without recording one: what the layout saves. */
export function knownSurfaceUsedAt(tabId: string): number | undefined {
  return usedAt.get(tabId);
}

/**
 * Seed the times of restored surfaces, given in their saved (sidebar) order. A surface saved with a time keeps it. One saved
 * without (an older layout, or a surface never shown) is placed by its restore order below every timed row, never at "now":
 * reopening Ave does not make an old terminal newer than today's conversations.
 */
export function restoreSurfaceUsedAt(surfaces: ReadonlyArray<{ tabId: string; usedAt?: number }>): void {
  surfaces.forEach((surface, index) => {
    usedAt.set(surface.tabId, surface.usedAt ?? -(index + 1));
  });
}

export function getActiveSurface(): ActiveSurface | null {
  return active;
}

export function subscribeActiveSurface(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useActiveSurface(): ActiveSurface | null {
  return useSyncExternalStore(subscribeActiveSurface, getActiveSurface);
}

/**
 * Report the window's active surface to main, where it is the tab the agent
 * tools default to when none is named (`ave:surface:set-active`). Mounted
 * once per window: this store is the window's one choice, whichever side
 * panel or pane it was made in. Cleared when the window's view goes away.
 */
export function useReportActiveSurface(api: AveApi): void {
  useEffect(() => {
    const setActive = api.setActiveSurface;
    if (!setActive) return undefined;
    let last: string | null | undefined;
    const report = () => {
      const surface = getActiveSurface();
      const key = surface ? `${surface.kind}\n${surface.tabId}` : null;
      if (key === last) return;
      last = key;
      void setActive(surface ? { kind: surface.kind, tabId: surface.tabId } : null);
    };
    report();
    const unsubscribe = subscribeActiveSurface(report);
    return () => {
      unsubscribe();
      void setActive(null);
    };
  }, [api]);
}
