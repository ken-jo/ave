import { createContext, useContext, useLayoutEffect, useSyncExternalStore } from "react";

/**
 * Whether a modal dialog is open anywhere in this window. `DialogContent` registers while it is mounted, so the count is
 * exact rather than read back from the DOM. Transient notices read it to hold themselves while a modal owns the person's
 * attention and focus, then show once it closes (DESIGN.md, notification hierarchy).
 */
let openModals = 0;
const listeners = new Set<() => void>();
const inlineOnboardingBlockers = { surface: 0, decision: 0 };
const onboardingListeners = new Set<() => void>();
let unblockNotificationPending = false;

/** Retained pane content can remain mounted while its pane is hidden. */
export const OnboardingSurfaceVisibilityContext = createContext(true);

export function getOnboardingBlockerCount(): number {
  return openModals + inlineOnboardingBlockers.surface + inlineOnboardingBlockers.decision;
}

const blockerChangeListeners = new Set<() => void>();

/**
 * Every change to the blocker count, up or down. A surface that queues behind the others (Welcome) reads the count minus its
 * own registrations, which never reaches zero while it holds a token, so it cannot wait for `subscribeOnboardingUnblocked`.
 */
export function subscribeOnboardingBlockers(listener: () => void): () => void {
  blockerChangeListeners.add(listener);
  return () => blockerChangeListeners.delete(listener);
}

function notifyBlockersChanged(): void {
  for (const listener of [...blockerChangeListeners]) listener();
}

export function subscribeOnboardingUnblocked(listener: () => void): () => void {
  onboardingListeners.add(listener);
  return () => onboardingListeners.delete(listener);
}

function notifyOnboardingUnblocked(): void {
  if (getOnboardingBlockerCount() !== 0 || unblockNotificationPending) return;
  unblockNotificationPending = true;
  // A commit can move an approval between surfaces. Wait for all of its layout effects before draining the queue.
  queueMicrotask(() => {
    unblockNotificationPending = false;
    if (getOnboardingBlockerCount() === 0) {
      for (const listener of onboardingListeners) listener();
    }
  });
}

function registerOnboardingBlocker(kind: keyof typeof inlineOnboardingBlockers = "surface"): () => void {
  inlineOnboardingBlockers[kind] += 1;
  notifyBlockersChanged();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    inlineOnboardingBlockers[kind] -= 1;
    notifyBlockersChanged();
    notifyOnboardingUnblocked();
  };
}

/** Take a hold when queuing a surface, and release it after the surface registers or the start is dropped. */
export const registerPendingSurface = registerOnboardingBlocker;

export function useOnboardingBlocker(active: boolean, kind: keyof typeof inlineOnboardingBlockers = "surface"): void {
  const visible = useContext(OnboardingSurfaceVisibilityContext);
  useLayoutEffect(() => {
    if (active && visible) return registerOnboardingBlocker(kind);
  }, [active, kind, visible]);
}

function emit(): void {
  for (const listener of listeners) listener();
}

/** Register one open modal; the returned release is idempotent so a double cleanup cannot drive the count negative. */
export function registerOpenModal(): () => void {
  openModals += 1;
  emit();
  notifyBlockersChanged();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openModals -= 1;
    emit();
    notifyBlockersChanged();
    notifyOnboardingUnblocked();
  };
}

function subscribeModalPresence(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function isModalOpen(): boolean {
  return openModals > 0;
}

export function useModalOpen(): boolean {
  return useSyncExternalStore(subscribeModalPresence, isModalOpen, () => false);
}
