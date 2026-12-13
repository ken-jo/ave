import { useContext, useLayoutEffect, useRef } from "react";
import { OnboardingSurfaceVisibilityContext } from "../../../components/ui/modal-presence.js";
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
export function GuideCue({ lesson, shown, surfaceKey }: { lesson: SurfaceGuideId; shown: boolean; surfaceKey: string }) {
  const paneVisible = useContext(OnboardingSurfaceVisibilityContext);
  const markerRef = useRef<HTMLSpanElement>(null);
  const active = shown && paneVisible;
  useLayoutEffect(() => {
    if (!active) return;
    return registerGuideCue({ lesson, surfaceKey, scope: () => markerRef.current?.parentElement ?? null });
  }, [active, lesson, surfaceKey]);
  return <span ref={markerRef} hidden data-guide-cue={lesson} />;
}
