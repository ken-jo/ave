import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import type { LiveChatHistory } from "../../../shared/chat-history-types.js";
import { isRefusedChatHistory } from "../../../shared/chat-history-types.js";
import type { AveApi } from "../types.js";
import { historyToEntries } from "../utils/history.js";

type Page = { sessionId: string; before: string; status: "ready" | "loading" | "failed" };

export interface EarlierMessages {
  status: Page["status"];
  load(): Promise<void>;
}

export function useEarlierMessages(api: AveApi, prepend: (entries: ChatEntry[]) => void, initial?: LiveChatHistory) {
  const [page, setPage] = useState<Page | undefined>(() => initial?.historyPage?.before
    ? { sessionId: initial.sessionId, before: initial.historyPage.before, status: "ready" }
    : undefined);
  // Object identity distinguishes even a second open of the same session and cursor.
  const current = useRef(page);
  const publish = useCallback((next?: Page) => {
    current.current = next;
    setPage(next);
  }, []);
  const reset = useCallback((sessionId: string, before?: string) => {
    publish(before ? { sessionId, before, status: "ready" } : undefined);
  }, [publish]);
  const cancel = useCallback(() => {
    const pending = current.current;
    if (pending?.status === "loading") publish({ ...pending, status: "ready" });
  }, [publish]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // The first send can replace a large file with a checkpoint and a compact
  // working history. Keep the displayed rows, but retire its cursor on replacement.
  const afterTurn = useCallback(async () => {
    const previous = current.current;
    if (!previous) return;
    const pending: Page = { ...previous, status: "loading" };
    publish(pending);
    try {
      const live = await api.chatGetHistory();
      if (!mounted.current || current.current !== pending) return;
      if (live && !isRefusedChatHistory(live) && live.sessionId === previous.sessionId) {
        publish(live.historyPage?.before ? { ...previous, status: "ready" } : undefined);
        return;
      }
    } catch {
      if (!mounted.current || current.current !== pending) return;
    }
    publish({ ...previous, status: "failed" });
  }, [api, publish]);

  const load = useCallback(async () => {
    if (!page || current.current !== page || page.status === "loading") return;
    const pending: Page = { ...page, status: "loading" };
    publish(pending);
    try {
      const history = await api.chatSessionHistory(page.sessionId, page.before);
      if (!mounted.current || current.current !== pending) return;
      // A non-paged response may be a fresh latest page. Never prepend it as older history.
      if (history.ok && history.historyPage && history.historyPage.before !== page.before && history.messages.length) {
        prepend(historyToEntries(history.messages));
        reset(page.sessionId, history.historyPage.before);
        return;
      }
    } catch {
      if (!mounted.current || current.current !== pending) return;
    }
    publish({ ...page, status: "failed" });
  }, [api, page, prepend, publish, reset]);

  const earlierMessages = useMemo(() => page ? { status: page.status, load } : undefined, [page, load]);
  return { reset, cancel, afterTurn, earlierMessages };
}
