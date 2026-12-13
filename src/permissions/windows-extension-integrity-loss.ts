const listeners = new Set<() => void>();

export function onWindowsExtensionIntegrityLoss(listener: () => void): void {
  listeners.add(listener);
}

/** Revoke in-flight evidence before the integrity refusal returns to the start caller. */
export function notifyWindowsExtensionIntegrityLoss(): void {
  for (const listener of listeners) listener();
}
