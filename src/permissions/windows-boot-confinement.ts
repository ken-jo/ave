let pending: Promise<void> | undefined;

export function publishWindowsBootConfinement(check: Promise<void>): void {
  const settlement = check.finally(() => {
    if (pending === settlement) pending = undefined;
  });
  pending = settlement;
}

/** Consumers read the current route after this promise settles. */
export function pendingWindowsBootConfinement(): Promise<void> | undefined {
  return pending;
}
