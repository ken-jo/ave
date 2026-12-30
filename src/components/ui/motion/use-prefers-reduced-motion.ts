import { useSyncExternalStore } from "react";

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const subscribers = new Set<() => void>();
let query: MediaQueryList | undefined;

function reducedMotionQuery(): MediaQueryList | undefined {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
  query ??= window.matchMedia(REDUCED_MOTION_QUERY);
  return query;
}

function getSnapshot(): boolean {
  return reducedMotionQuery()?.matches ?? false;
}

function onChange(): void {
  for (const notify of subscribers) notify();
}

function subscribe(notify: () => void): () => void {
  const active = reducedMotionQuery();
  if (!active) return () => {};
  if (subscribers.size === 0) active.addEventListener("change", onChange);
  subscribers.add(notify);
  return () => {
    subscribers.delete(notify);
    if (subscribers.size === 0) {
      active.removeEventListener("change", onChange);
      query = undefined;
    }
  };
}

/** Motion primitives and renderer hooks observe the same OS preference in each window. */
export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
