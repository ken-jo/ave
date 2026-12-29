import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { isRefusedChatHistory, type LiveChatHistory } from "../../../shared/chat-history-types.js";
import { historyCursor, moveHistory, openHistory, visibleHistory, type Direction, type HistoryWindow } from "../state/history-window.js";
import { transcriptBudget } from "../state/transcript-budget.js";
import type { AveApi } from "../types.js";
import { historyToEntries } from "../utils/history.js";

export const HISTORY_IDLE_MS = 5_000;

export interface HistoryPageOptions {
  hidden?: boolean;
  protected?: boolean | (() => boolean);
}

export interface EarlierMessages {
  status: "ready" | "loading" | "failed";
  subscribe?(listener: () => void): () => void;
  load(canApply?: (applying?: boolean) => boolean, firstMounted?: () => ChatEntry | undefined): Promise<void>;
  latest?(): void;
}

type Reader = { window: HistoryWindow; loading?: Direction; failed?: Direction };
type Page = LiveChatHistory["historyPage"];

function reader(sessionId: string, page?: Page): Reader | undefined {
  const window = openHistory(sessionId, page);
  return window && { window };
}

export function useEarlierMessages(
  api: AveApi, liveEntries: ChatEntry[], restore: (entries: ChatEntry[]) => void,
  initial?: LiveChatHistory, options?: HistoryPageOptions,
) {
  const [state, setState] = useState(() => reader(initial?.sessionId ?? "", initial?.historyPage));
  const [ticket] = useState(() => ({}));
  const budget = transcriptBudget(document);
  // Object identity distinguishes even a second open of the same session and cursor.
  const current = useRef(state);
  const attached = useRef(true);
  const guards = useRef(options);
  useLayoutEffect(() => { guards.current = options; }, [options]);
  const protectedRows = useCallback(() => {
    const guard = guards.current?.protected;
    return typeof guard === "function" ? guard() : !!guard;
  }, []);

  const reserve = useCallback((next?: Reader) => {
    if (next?.window.bytes) budget.set(ticket, { session: next.window.sessionId, cost: next.window.bytes });
    else budget.delete(ticket);
  }, [budget, ticket]);
  useLayoutEffect(() => {
    attached.current = true;
    reserve(current.current);
    return () => {
      attached.current = false;
      budget.delete(ticket);
    };
  }, [budget, reserve, ticket]);

  const publish = useCallback((next?: Reader) => {
    if (!attached.current) return;
    current.current = next;
    reserve(next);
    setState(next);
  }, [reserve]);
  const reset = useCallback((sessionId: string, before?: string, metadata?: Page) => {
    publish(reader(sessionId, { ...metadata, before }));
  }, [publish]);
  const cancel = useCallback(() => {
    const pending = current.current;
    if (pending?.loading) publish({ window: pending.window });
  }, [publish]);
  const latest = useCallback(() => {
    const visible = current.current?.window;
    if (visible?.pages.length) publish(reader(visible.sessionId, visible.tail));
  }, [publish]);
  const returnToLive = useCallback(() => {
    if (current.current?.window.later) latest();
  }, [latest]);

  // A hidden tile may still have a selection or be reading an older page.
  // Release only repeatable rows at the live end, never its stream or draft.
  useEffect(() => {
    if (!options?.hidden || !state?.window.pages.length || state.loading || state.window.later) return;
    const timer = setTimeout(() => {
      if (current.current === state && !protectedRows()) latest();
    }, HISTORY_IDLE_MS);
    return () => clearTimeout(timer);
  }, [options?.hidden, state, latest, protectedRows]);

  // Replacing an older message turns the restored prefix into the new live
  // conversation. Only the host's accepted replacement may consume it.
  const takeReplayPrefix = useCallback((id: string | undefined) => {
    const active = current.current?.window;
    if (!id || !active?.pages.some(page => page.entries.some(row =>
      (row.kind === "user" || row.kind === "imported_trigger") && row.messageId === id))) return;
    const prefix = visibleHistory([], active);
    reset(active.sessionId, active.pages[0]?.before);
    return prefix;
  }, [reset]);

  // The first send can replace a large file with a compact working history.
  // Never join a new live tail to pages minted for a different boundary.
  const afterTurn = useCallback(async () => {
    const previous = current.current?.window;
    if (!previous) return;
    const pending: Reader = { window: previous, loading: "earlier" };
    publish(pending);
    try {
      const live = await api.chatGetHistory();
      if (!attached.current || current.current !== pending) return;
      if (live && !isRefusedChatHistory(live) && live.sessionId === previous.sessionId) {
        if (!live.historyPage?.before) {
          publish();
        } else if (live.historyPage.before !== previous.tail.before && live.messages.length) {
          restore(historyToEntries(live.messages));
          publish(reader(live.sessionId, live.historyPage));
        } else publish({ window: previous });
        return;
      }
    } catch {
      if (!attached.current || current.current !== pending) return;
    }
    publish({ window: previous, failed: "earlier" });
  }, [api, publish, restore]);

  const controls = useMemo(() => {
    const control = (direction: Direction): EarlierMessages | undefined => {
      if (!state) return;
      const { window } = state;
      const cursor = historyCursor(window, direction);
      if (!cursor) return;
      // A control is valid for one read only. Notify just the paging UI when it
      // starts. Completion, cancellation and errors publish fresh controls.
      const listeners = new Set<() => void>();
      let loading = state.loading === direction;
      const idle = state.failed === direction ? "failed" : "ready";
      return {
        get status(): EarlierMessages["status"] { return loading ? "loading" : idle; },
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        ...(direction === "later" && { latest }),
        async load(canApply, firstMounted) {
          if (!attached.current || current.current !== state || state.loading || protectedRows() || canApply?.() === false) return;
          const pending: Reader = { window, loading: direction };
          current.current = pending;
          loading = true;
          for (const listener of listeners) listener();
          try {
            const history = await api.chatSessionHistory(window.sessionId, cursor);
            if (!attached.current || current.current !== pending) return;
            // A non-paged response may be a fresh latest page. Never insert it here.
            if (history.ok && history.historyPage && history.messages.length) {
              const next = moveHistory(window, direction, history.historyPage, historyToEntries(history.messages),
                budget.available(ticket, window.sessionId), direction === "later" ? firstMounted?.() : undefined);
              if (next) {
                if (protectedRows() || canApply?.(true) === false) publish({ window });
                else publish({ window: next });
                return;
              }
            }
          } catch {
            if (!attached.current || current.current !== pending) return;
          }
          publish({ window, failed: direction });
        },
      };
    };
    return { earlierMessages: control("earlier"), laterMessages: control("later") };
  }, [api, budget, latest, protectedRows, publish, state, ticket]);
  const entries = useMemo(() => visibleHistory(liveEntries, state?.window), [liveEntries, state?.window]);
  return { entries, reset, cancel, afterTurn, returnToLive, takeReplayPrefix, ...controls };
}
