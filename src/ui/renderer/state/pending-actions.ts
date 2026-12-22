import { useSyncExternalStore } from "react";

// Keep only pending keys across mounts. The initiating control owns the result.
export function createPendingActions() {
  let pending = new Set<string>();
  const listeners = new Set<() => void>();
  const subscribe = (notify: () => void) => {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
  };
  const publish = (next: Set<string>) => {
    pending = next;
    for (const notify of listeners) notify();
  };

  async function run<T>(key: string, action: () => Promise<T>) {
    if (pending.has(key)) return;
    publish(new Set(pending).add(key));
    try {
      return await action();
    } finally {
      const next = new Set(pending);
      next.delete(key);
      publish(next);
    }
  }

  return { subscribe, snapshot: (): ReadonlySet<string> => pending, run };
}

export function usePending(actions: ReturnType<typeof createPendingActions>) {
  return useSyncExternalStore(actions.subscribe, actions.snapshot, actions.snapshot);
}
