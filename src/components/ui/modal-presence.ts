import { createContext, useCallback, useContext, useLayoutEffect, useSyncExternalStore } from "react";

/**
 * Whether a modal dialog is open anywhere in this window. `DialogContent` registers while it is mounted, so the count is
 * exact rather than read back from the DOM. Transient notices read it to hold themselves while a modal owns the person's
 * attention and focus, then show once it closes (DESIGN.md, notification hierarchy).
 */
let openModals = 0;
const listeners = new Set<() => void>();
const onboardingListeners = new Set<() => void>();
let unblockNotificationPending = false;

/**
 * What an onboarding registration is, so each reader names what it looks past instead of subtracting counts:
 * - `decision`: a surface that holds a decision the user has to see (a modal, an approval, a question, a browser prompt).
 * - `settings`: a drawn Settings view. Proposals wait behind it; Welcome and the guide shortcut open over it.
 * - `welcome`: Welcome's own dialog while it is on screen.
 * - `welcome-pending`: Welcome wanting the screen without being on it (an accepted start, or Welcome stepped aside).
 */
export type OnboardingBlockerKind = "decision" | "settings" | "welcome" | "welcome-pending";

interface OnboardingEntry {
  kind: OnboardingBlockerKind;
  /** Names one particular registration, for a reader that follows that surface (see `useOnboardingEntryPresent`). */
  key?: string | undefined;
  owner?: symbol | undefined;
}
const onboardingEntries = new Set<OnboardingEntry>();

/** Retained pane content can remain mounted while its pane is hidden. */
export const OnboardingSurfaceVisibilityContext = createContext(true);

/** The kind a DialogContent registers as; Welcome's dialog sets it to `welcome`. */
export const OnboardingDialogKindContext = createContext<OnboardingBlockerKind>("decision");

/** Every visible registration. Proposals wait for this to reach zero. */
export function getOnboardingBlockerCount(): number {
  return onboardingEntries.size;
}

/** Visible registrations other than the kinds the reader looks past. */
export function countOnboardingBlockers(ignoring: readonly OnboardingBlockerKind[]): number {
  let count = 0;
  for (const entry of onboardingEntries) if (!ignoring.includes(entry.kind)) count += 1;
  return count;
}

/** A reader may look past its own visible decision while every other entry still blocks it. */
export function ownsOnlyOnboardingBlocker(owner: symbol): boolean {
  return onboardingEntries.size === 1 && [...onboardingEntries][0]?.owner === owner;
}

function isOnboardingEntryPresent(key: string): boolean {
  for (const entry of onboardingEntries) if (entry.key === key) return true;
  return false;
}

const blockerChangeListeners = new Set<() => void>();

/**
 * Every change to the registrations, up or down. A reader that looks past some kinds (Welcome, the guide shortcut) cannot
 * wait for `subscribeOnboardingUnblocked`, which only fires once nothing at all is registered.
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

/** Register one entry; the returned release is idempotent so a double cleanup cannot drive the count negative. */
function registerOnboardingEntry(kind: OnboardingBlockerKind, key?: string, owner?: symbol): () => void {
  const entry: OnboardingEntry = { kind, key, owner };
  onboardingEntries.add(entry);
  notifyBlockersChanged();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    onboardingEntries.delete(entry);
    notifyBlockersChanged();
    notifyOnboardingUnblocked();
  };
}

/** Take a hold when queuing a surface, and release it after the surface registers or the start is dropped. */
export function registerPendingSurface(kind: OnboardingBlockerKind = "welcome-pending"): () => void {
  return registerOnboardingEntry(kind);
}

/**
 * Registers while `active` and drawn: a surface inside a hidden pane (`OnboardingSurfaceVisibilityContext`) registers
 * nothing. `key` names this registration for a reader that follows it.
 */
export function useOnboardingBlocker(active: boolean, kind: OnboardingBlockerKind = "decision", key?: string, owner?: symbol): void {
  const visible = useContext(OnboardingSurfaceVisibilityContext);
  useLayoutEffect(() => {
    if (active && visible) return registerOnboardingEntry(kind, key, owner);
  }, [active, visible, kind, key, owner]);
}

/** Whether proposals wait: something is registered. */
export function useOnboardingBlocked(): boolean {
  return useSyncExternalStore(subscribeOnboardingBlockers, () => getOnboardingBlockerCount() > 0, () => false);
}

/** Whether the registration named `key` is present, that is, its surface is mounted, active and drawn. */
export function useOnboardingEntryPresent(key: string): boolean {
  const read = useCallback(() => isOnboardingEntryPresent(key), [key]);
  return useSyncExternalStore(subscribeOnboardingBlockers, read, () => false);
}

function emit(): void {
  for (const listener of listeners) listener();
}

/** Register one open modal; the returned release is idempotent so a double cleanup cannot drive the count negative. */
export function registerOpenModal(kind: OnboardingBlockerKind = "decision"): () => void {
  openModals += 1;
  emit();
  const releaseEntry = registerOnboardingEntry(kind);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openModals -= 1;
    emit();
    releaseEntry();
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
