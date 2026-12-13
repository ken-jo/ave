import { useSyncExternalStore } from "react";
import { hasSuggestedReplyCommandPrefix } from "../../../shared/suggested-reply.js";
import type { AveApi } from "../types.js";

export interface SuggestedRepliesSnapshot {
  text: string | null;
  isDismissed: boolean;
}

export interface SuggestedReplies extends SuggestedRepliesSnapshot {
  onAccept(): void;
  onDismiss(): void;
}

function createSuggestedRepliesStore() {
  const subscribers = new Set<() => void>();
  let completedStreamId: number | null = null;
  const empty: SuggestedReplies = { text: null, isDismissed: false, onAccept: reset, onDismiss: dismiss };
  let snapshot = empty;

  function update(next: SuggestedReplies): void {
    if (snapshot === next) return;
    snapshot = next;
    for (const subscriber of subscribers) subscriber();
  }

  function reset(): void {
    completedStreamId = null;
    update(empty);
  }

  function dismiss(): void {
    if (snapshot.text !== null && !snapshot.isDismissed) update({ ...snapshot, isDismissed: true });
  }

  return {
    reset,
    complete(streamId: number) {
      reset();
      completedStreamId = streamId;
    },
    publish(streamId: number, reply: unknown) {
      if (streamId !== completedStreamId || snapshot.isDismissed) return;
      if (typeof reply !== "string" || !reply.trim() || hasSuggestedReplyCommandPrefix(reply)) {
        update(empty);
        return;
      }
      update({ ...empty, text: reply });
    },
    subscribe(subscriber: () => void) {
      subscribers.add(subscriber);
      return () => { subscribers.delete(subscriber); };
    },
    getSnapshot: () => snapshot,
  };
}

// A group's API is stable across view remounts and filters to that group's stream.
const stores = new WeakMap<AveApi, ReturnType<typeof createSuggestedRepliesStore>>();

export function suggestedRepliesStore(api: AveApi) {
  let store = stores.get(api);
  if (!store) {
    store = createSuggestedRepliesStore();
    stores.set(api, store);
  }
  return store;
}

export function useSuggestedReplies(api: AveApi): SuggestedReplies {
  const store = suggestedRepliesStore(api);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
