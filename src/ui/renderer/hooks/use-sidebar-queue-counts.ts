import { useCallback, useEffect, useMemo, useState } from "react";
import type { ConversationInputState } from "../../../shared/conversation-input-command.js";
import { chatGroupApi } from "../components/PaneFrame.js";
import type { AveApi } from "../types.js";

export interface SidebarQueueCount {
  readonly count: number;
  readonly paused: boolean;
}

interface OwnedQueueCount extends SidebarQueueCount {
  readonly sessionId: string;
}

export function useSidebarQueueCounts(api: AveApi, liveGroupIds: ReadonlySet<string>): ReadonlyMap<string, SidebarQueueCount> {
  const [main, setMain] = useState<ReadonlyMap<string, OwnedQueueCount>>(() => new Map());
  const [side, setSide] = useState<ReadonlyMap<string, OwnedQueueCount>>(() => new Map());
  const update = useCallback((current: ReadonlyMap<string, OwnedQueueCount>, owner: string, state: ConversationInputState) => {
    const count = state.snapshot.rows.length;
    const paused = state.snapshot.paused || state.snapshot.rows.some(row => row.delivery.state === "paused");
    const previous = current.get(owner);
    if (!count || state.snapshot.retired) {
      if (!previous || previous.sessionId !== state.sessionId) return current;
      const next = new Map(current);
      next.delete(owner);
      return next;
    }
    if (previous?.sessionId === state.sessionId && previous.count === count && previous.paused === paused) return current;
    return new Map(current).set(owner, { sessionId: state.sessionId, count, paused });
  }, []);

  useEffect(() => {
    setMain(current => {
      if ([...current.keys()].every(id => liveGroupIds.has(id))) return current;
      return new Map([...current].filter(([id]) => liveGroupIds.has(id)));
    });
    const subscriptions = [...liveGroupIds].map(id => chatGroupApi(api, id).onChatQueueUpdated?.(state => {
      setMain(current => {
        // An empty snapshot in a new session replaces the group's previous queue.
        if (!state.snapshot.rows.length && !state.snapshot.retired && current.has(id)) {
          const next = new Map(current);
          next.delete(id);
          return next;
        }
        return update(current, id, state);
      });
    }));
    return () => { for (const unsubscribe of subscriptions) unsubscribe?.(); };
  }, [api, liveGroupIds, update]);

  useEffect(() => api.sideChat?.onQueueUpdated?.(state => {
    setSide(current => update(current, state.sessionId, state));
  }), [api, update]);

  return useMemo(() => {
    const counts = new Map<string, SidebarQueueCount>(side);
    for (const [id, queue] of main) {
      if (liveGroupIds.has(id)) counts.set(queue.sessionId, queue);
    }
    return counts;
  }, [liveGroupIds, main, side]);
}
