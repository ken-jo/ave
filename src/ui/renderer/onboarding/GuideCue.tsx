import { useContext, useLayoutEffect, useRef } from "react";
import { OnboardingSurfaceVisibilityContext, useOnboardingBlocker } from "../../../components/ui/modal-presence.js";
import type { SurfaceGuideId } from "./surface-guides.js";

/**
 * A surface that has a guide says so while the user has it in front of them. The guide host reads these cues; a cue that goes
 * away (the tab left the front, the pane was hidden or closed) withdraws its request, so a guide never opens for a surface the
 * user already left.
 */
export interface GuideCueEntry {
  /** Registration order: the first surface the user brought up is first. */
  order: number;
  lesson: SurfaceGuideId;
  /** The tab or panel the cue stands for, so a surface that moves to another pane is recognized as the same one. */
  surfaceKey: string;
  /** Where the guide looks for its anchors: the element that holds the cue, which holds the surface's chrome too. */
  scope: () => Element | null;
  /**
   * The cue sits in a surface that holds the onboarding blocker registry while it is shown (Settings), so its guide does not
   * wait for that surface, or another like it, to close. Anything else open on top still holds the guide.
   */
  insideBlocker: boolean;
}

let nextOrder = 0;
const cues = new Set<GuideCueEntry>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function registerGuideCue(entry: Omit<GuideCueEntry, "order">): () => void {
  const cue: GuideCueEntry = { ...entry, order: nextOrder++ };
  cues.add(cue);
  emit();
  return () => {
    if (!cues.delete(cue)) return;
    emit();
  };
}

const hostingBlockers = new Set<{ scope: Element | null }>();

/**
 * The onboarding blocker registration of a surface that hosts guides of its own (Settings, for Marketplace): it holds back
 * proposals and other surfaces' guides like any blocker, and is counted here so the guides inside such a surface can tell
 * these registrations from something opened over it. Registered only while the pane is visible, as the blocker is.
 */
export function useGuideHostingBlocker(scope: Element | null = null): void {
  const visible = useContext(OnboardingSurfaceVisibilityContext);
  useOnboardingBlocker(true);
  useLayoutEffect(() => {
    if (!visible) return;
    const blocker = { scope };
    hostingBlockers.add(blocker);
    emit();
    return () => {
      hostingBlockers.delete(blocker);
      emit();
    };
  }, [scope, visible]);
}

/** Blocker registrations held by surfaces that host guides of their own. */
export function guideHostingBlockerCount(): number {
  return hostingBlockers.size;
}

/** The visible Settings pane that contains the replay invoker, if any. */
export function guideHostingScopeFor(invoker: HTMLElement | null): Element | null {
  if (!invoker) return null;
  for (const { scope } of hostingBlockers) {
    if (scope?.contains(invoker)) return scope;
  }
  return null;
}

export function isGuideHostingScopeActive(element: Element | null): boolean {
  return element !== null && [...hostingBlockers].some(({ scope }) => scope === element);
}

export function listGuideCues(): GuideCueEntry[] {
  return [...cues].sort((a, b) => a.order - b.order);
}

export function subscribeGuideCues(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Placed as a direct child of the element that holds a surface and its chrome. It renders an empty hidden marker; `shown` is
 * whether the user has the surface in front of them (the tile is visible and focused, the tab is at the front).
 */
export function GuideCue({ lesson, shown, surfaceKey, insideBlocker = false }: {
  lesson: SurfaceGuideId;
  shown: boolean;
  surfaceKey: string;
  /** The surface holds the onboarding blocker registry through `useGuideHostingBlocker` (Settings). */
  insideBlocker?: boolean;
}) {
  const paneVisible = useContext(OnboardingSurfaceVisibilityContext);
  const markerRef = useRef<HTMLSpanElement>(null);
  const active = shown && paneVisible;
  useLayoutEffect(() => {
    if (!active) return;
    return registerGuideCue({
      lesson,
      surfaceKey,
      scope: () => markerRef.current?.parentElement ?? null,
      insideBlocker,
    });
  }, [active, lesson, surfaceKey, insideBlocker]);
  return <span ref={markerRef} hidden data-guide-cue={lesson} />;
}
