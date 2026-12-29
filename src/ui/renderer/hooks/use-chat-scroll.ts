import { locateStar } from "./use-starred.js";
import { findBar, findBarInset, findHit } from "../state/find-bar.js";
import { windowNavigation } from "../state/transcript-range.js";
import { usePrefersReducedMotion } from "../../../components/ui/motion/use-prefers-reduced-motion.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { flushSync } from "react-dom";
import type { TranscriptView } from "../state/transcript-view.js";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import type { ViewModeState } from "../components/ViewModeBanner.js";
import { bottomFollowSignature } from "../utils/chat-entry-revision.js";
import {
  CHAT_BOTTOM_THRESHOLD_PX,
  clampScrollTop,
  type SavedChatScrollPosition,
} from "../state/chat-scroll-store.js";

export type ChatMessageRevealRequest = {
  sessionId: string;
  nonce: number;
} & ({ messageId: string } | { starRank: number });

export interface UseChatScrollParams {
  view: TranscriptView;
  entries: ChatEntry[];
  currentSessionId: string;
  chatEndRef: RefObject<HTMLDivElement | null>;
  viewMode: ViewModeState | null;
  searchOpen: boolean;
  searchQuery?: string;
  searchCase?: boolean;
  searchMatches: number[];
  searchIdx: number;
  /** Only the entries near the viewport are mounted. */
  windowed?: boolean;
  /** The tile around this transcript is mounted but not drawn. */
  hidden: boolean;
  revealMessage?: ChatMessageRevealRequest | null;
  onMessageRevealHandled?: (nonce: number) => void;
}

export interface UseChatScrollResult {
  scrollViewportRef: RefObject<HTMLDivElement | null>;
  showJumpToBottom: boolean;
  scrollChatToBottom: (behavior?: ScrollBehavior) => void;
  handleJumpToEntry: (entryIndex: number) => void;
}

/** Restore this view's bottom gap on return and follow new output while pinned. */
export function useChatScroll({
  view,
  entries,
  currentSessionId,
  chatEndRef,
  viewMode,
  searchOpen,
  searchQuery,
  searchCase,
  searchMatches,
  searchIdx,
  windowed = false,
  hidden,
  revealMessage,
  onMessageRevealHandled,
}: UseChatScrollParams): UseChatScrollResult {
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const previousEntryCountRef = useRef(entries.length);
  const previousSessionIdRef = useRef(currentSessionId);
  const pinnedToBottomRef = useRef(true);
  // True from a scroll to the find hit until the reader, or another jump, moves the transcript.
  const followsHit = useRef(false);
  const autoBottomPinFrameRef = useRef<number | null>(null);
  const revealedNonceRef = useRef<number | null>(null);
  const observedRevealSessionRef = useRef<number | null>(null);
  const scrollFollowSignature = useMemo(() => bottomFollowSignature(entries), [entries]);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);

  // Keep scroll-listener callbacks stable through refs; per-append resubscription can misread grown scrollHeight as a user
  // scroll and unpin the transcript.
  const scrollSnapshotInputsRef = useRef({ view, sessionId: currentSessionId, entryCount: entries.length });
  useLayoutEffect(() => {
    scrollSnapshotInputsRef.current = { view, sessionId: currentSessionId, entryCount: entries.length };
  });

  const isNearBottom = useCallback(() => {
    const viewport = scrollViewportRef.current;
    if (!viewport) return true;
    const navigation = windowNavigation(viewport);
    if (navigation) return navigation.pinned();
    return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= CHAT_BOTTOM_THRESHOLD_PX;
  }, [scrollViewportRef]);

  const saveScrollPosition = useCallback((
    viewport: HTMLElement | null = scrollViewportRef.current,
    options: { preserveAwayFromBottom?: boolean } = {},
  ) => {
    if (!viewport || view !== scrollSnapshotInputsRef.current.view) return;
    const { sessionId, entryCount } = scrollSnapshotInputsRef.current;
    const snapshot: SavedChatScrollPosition = {
      sessionId,
      top: viewport.scrollTop,
      bottomGap: Math.max(0, viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight),
      entryCount,
    };
    view.saveScroll(snapshot, options.preserveAwayFromBottom);
  }, [scrollViewportRef, view]);

  const restoredViewRef = useRef<TranscriptView | null>(null);

  // A hidden tile stays mounted and loses its viewport geometry. Restore the
  // same view's saved bottom gap once it becomes visible again.
  useLayoutEffect(() => {
    if (!hidden) return;
    restoredViewRef.current = null;
  }, [hidden]);

  useLayoutEffect(() => {
    const viewport = scrollViewportRef.current;
    // A hidden tile's viewport has no size to restore into; the restore runs
    // when it is shown again, which is why `hidden` is a dependency. It restores
    // the saved distance from the bottom (`bottomGap`), not `top`, so content
    // appended while the tile was hidden shifts what comes back into view.
    if (hidden || !viewport || !currentSessionId || windowNavigation(viewport)) return;
    if (restoredViewRef.current === view) return;

    const saved = view.scroll;
    if (saved && entries.length === 0 && viewport.scrollHeight <= viewport.clientHeight) {
      return;
    }

    const applyRestore = () => {
      if (windowNavigation(viewport)) return;
      const targetTop = saved
        ? viewport.scrollHeight - viewport.clientHeight - saved.bottomGap
        : viewport.scrollHeight;
      viewport.scrollTop = clampScrollTop(targetTop, viewport);
      const bottomGap = Math.max(0, viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight);
      const nearBottom = bottomGap <= CHAT_BOTTOM_THRESHOLD_PX;
      pinnedToBottomRef.current = nearBottom;
      setShowJumpToBottom(!nearBottom);
      saveScrollPosition(viewport);
    };

    applyRestore();
    previousEntryCountRef.current = entries.length;
    previousSessionIdRef.current = currentSessionId;
    restoredViewRef.current = view;
    const frame = window.requestAnimationFrame(applyRestore);
    return () => window.cancelAnimationFrame(frame);
  }, [currentSessionId, entries.length, hidden, saveScrollPosition, scrollViewportRef, view]);

  const cancelAutoBottomPin = useCallback(() => {
    if (autoBottomPinFrameRef.current === null) return;
    window.cancelAnimationFrame(autoBottomPinFrameRef.current);
    autoBottomPinFrameRef.current = null;
  }, []);

  const pinChatToBottom = useCallback(() => {
    const viewport = scrollViewportRef.current;
    if (viewport) {
      viewport.scrollTop = viewport.scrollHeight;
    } else {
      chatEndRef.current?.scrollIntoView({ behavior: "auto" });
    }
    pinnedToBottomRef.current = true;
    setShowJumpToBottom(false);
  }, [chatEndRef, scrollViewportRef]);

  const scheduleAutoBottomPin = useCallback(() => {
    if (windowNavigation(scrollViewportRef.current) || autoBottomPinFrameRef.current !== null) return;
    autoBottomPinFrameRef.current = window.requestAnimationFrame(() => {
      autoBottomPinFrameRef.current = null;
      pinChatToBottom();
    });
  }, [pinChatToBottom]);

  useEffect(() => {
    const viewport = scrollViewportRef.current;
    const ResizeObserverImpl = typeof window !== "undefined" ? window.ResizeObserver : undefined;
    if (!viewport || typeof ResizeObserverImpl !== "function") return;
    const observer = new ResizeObserverImpl(() => {
      if (viewMode) return;
      // A hidden tile's viewport reports 0×0, where `isNearBottom()` is true of every scroll position. Acting on that pins a
      // transcript the user had scrolled up in to its bottom, and the pin outlives the hiding.
      if (viewport.clientHeight === 0) return;
      if (pinnedToBottomRef.current || isNearBottom()) {
        scheduleAutoBottomPin();
      }
    });
    observer.observe(viewport);
    if (viewport.firstElementChild instanceof HTMLElement) {
      observer.observe(viewport.firstElementChild);
    }
    return () => observer.disconnect();
  }, [isNearBottom, scheduleAutoBottomPin, scrollViewportRef, viewMode]);

  const scrollChatToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    followsHit.current = false;
    cancelAutoBottomPin();
    const viewport = scrollViewportRef.current;
    if (viewport) {
      const navigation = windowNavigation(viewport);
      if (navigation) navigation.latest();
      else if (typeof viewport.scrollTo === "function") {
        viewport.scrollTo({ top: viewport.scrollHeight, behavior });
      } else {
        viewport.scrollTop = viewport.scrollHeight;
      }
    } else {
      chatEndRef.current?.scrollIntoView({ behavior });
    }
    pinnedToBottomRef.current = true;
    setShowJumpToBottom(false);
  }, [cancelAutoBottomPin, chatEndRef, scrollViewportRef]);

  useLayoutEffect(() => {
    const binding = view;
    return () => {
      if (scrollSnapshotInputsRef.current.view === binding) cancelAutoBottomPin();
    };
  }, [cancelAutoBottomPin, view]);

  const match = searchOpen ? searchMatches[searchIdx] : undefined;
  // Publishing another block of ranks must not scroll back to the same hit.
  const fullMatches = windowed ? undefined : searchMatches;
  const fullIndex = windowed ? undefined : searchIdx;
  const suspended = windowed && hidden;
  const reduceMotion = usePrefersReducedMotion();
  const finding = match !== undefined && !hidden;
  const revealHit = useRef<(() => void) | undefined>(undefined);

  // The find bar floats over the transcript and changes height with its results. Keep every scroll target below it, and give the
  // first messages room to move there.
  useLayoutEffect(() => {
    const viewport = scrollViewportRef.current;
    const bar = viewport && findBar(viewport);
    const content = viewport?.firstElementChild;
    if (!finding || !viewport || !bar || !(content instanceof HTMLElement)) return;
    let inset = 0;
    let space = 0;
    const reserve = (next: number) => {
      // A short conversation parked near its end counts as pinned there, so the room covers that distance too.
      const room = next && next + CHAT_BOTTOM_THRESHOLD_PX;
      // Read the offset first: less room can shorten the content past it, and the browser then moves it.
      const top = viewport.scrollTop;
      viewport.style.scrollPaddingTop = next ? `${next}px` : "";
      content.style.marginTop = room ? `${room}px` : "";
      if (room !== space) viewport.scrollTop = top + room - space;
      inset = next;
      space = room;
    };
    reserve(findBarInset(viewport));
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
      const next = findBarInset(viewport);
      if (next === inset) return;
      reserve(next);
      // Setting the offset stops a smooth scroll that is still on its way, so aim at the hit again.
      if (followsHit.current) flushSync(() => revealHit.current?.());
    });
    observer?.observe(bar);
    observer?.observe(viewport);
    // Once the reader moves the transcript, neither the bar nor new output brings the hit back.
    const release = () => { followsHit.current = false; };
    const events = ["wheel", "pointerdown", "keydown"];
    const area = viewport.parentElement ?? viewport;
    for (const name of events) area.addEventListener(name, release, { capture: true, passive: true });
    return () => {
      observer?.disconnect();
      for (const name of events) area.removeEventListener(name, release, true);
      reserve(0);
    };
  }, [finding]);

  const navigatedSearch = useRef<{ view: TranscriptView; match: number; windowed: boolean; query?: string; caseSensitive?: boolean } | undefined>(undefined);
  useEffect(() => {
    if (match === undefined) navigatedSearch.current = undefined;
    if (suspended || match === undefined) return;
    const prior = navigatedSearch.current;
    const same = prior?.view === view && prior.match === match && prior.windowed === windowed && prior.query === searchQuery && prior.caseSensitive === searchCase;
    // Streamed text republishes the ranks; the plain transcript aims again only while the reader stays with the hit.
    if (same && (windowed || !followsHit.current)) return;
    const remember = () => { navigatedSearch.current = { view, match, windowed, query: searchQuery, caseSensitive: searchCase }; };
    const viewport = scrollViewportRef.current;
    if (!viewport) return;
    let frame = 0;
    const reveal = () => {
      followsHit.current = true;
      const navigation = windowNavigation(viewport);
      if (navigation) {
        remember();
        cancelAutoBottomPin();
        pinnedToBottomRef.current = false;
        navigation.around(match);
        return;
      }
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        const target = findHit(viewport, match);
        if (!target) return;
        remember();
        // `scrollPaddingTop` keeps both alignments below the find bar.
        const fits = target.offsetHeight <= viewport.clientHeight - (parseFloat(viewport.style.scrollPaddingTop) || 0);
        target.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: fits ? "center" : "start" });
      });
    };
    revealHit.current = reveal;
    reveal();
    return () => window.cancelAnimationFrame(frame);
  }, [cancelAutoBottomPin, suspended, match, reduceMotion, scrollViewportRef, searchQuery, searchCase, fullMatches, fullIndex, view, windowed]);

  useEffect(() => {
    setShowJumpToBottom(false);
  }, [currentSessionId]);

  // Mount-scoped: every dependency is stable, so the listener is attached once
  // for the lifetime of the transcript viewport (ChatTranscript renders its
  // ScrollArea unconditionally). The eager `measure(true)` is a one-shot seed of
  // the pinned/jump-button state — it must never re-run mid-conversation, see
  // the note on `scrollSnapshotInputsRef`.
  useEffect(() => {
    const viewport = scrollViewportRef.current;
    if (!viewport) return;
    // Scroll events are dispatched a frame after the offset changes, so the content can grow in between: a pin that landed
    // at the bottom is then measured as a gap. Growth and pins never move `scrollTop` up; only the user (wheel, keys,
    // scrollbar) or a clamp from content shrinking does, and a clamp lands at the bottom. So a pinned transcript is
    // released only when the offset moved up and the viewport is no longer near the bottom.
    let lastScrollTop = viewport.scrollTop;
    // `seed` measures the mounted viewport once; there is no earlier offset to compare with, so it reads the bottom only.
    const measure = (seed: boolean) => {
      // Hiding the tile zeroes the viewport, and the browser may report that as a scroll. Measured there, every position reads
      // as "at the bottom" and would overwrite the one the restore puts back when the tile returns.
      if (viewport.clientHeight === 0) return;
      const movedUp = viewport.scrollTop < lastScrollTop - 1;
      lastScrollTop = viewport.scrollTop;
      const nearBottom = isNearBottom();
      const pinned = windowNavigation(viewport)?.pinned() ?? (nearBottom || (!seed && pinnedToBottomRef.current && !movedUp));
      pinnedToBottomRef.current = pinned;
      if (pinned && !nearBottom) scheduleAutoBottomPin();
      if (!pinned) cancelAutoBottomPin();
      setShowJumpToBottom(!pinned);
      saveScrollPosition(viewport);
    };
    const onScroll = () => measure(false);
    measure(true);
    viewport.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      saveScrollPosition(viewport, { preserveAwayFromBottom: true });
      viewport.removeEventListener("scroll", onScroll);
    };
  }, [cancelAutoBottomPin, isNearBottom, saveScrollPosition, scheduleAutoBottomPin, scrollViewportRef]);

  useEffect(() => {
    const previousEntryCount = previousEntryCountRef.current;
    const previousSessionId = previousSessionIdRef.current;
    previousEntryCountRef.current = entries.length;
    previousSessionIdRef.current = currentSessionId;
    // Suppress auto-scroll while in view-mode so new live entries don't yank the viewport away from the frozen checkpoint
    // slice the user is reading.
    if (viewMode) return;
    if (
      entries.length > 1 &&
      (previousEntryCount === 0 || previousSessionId !== currentSessionId)
    ) {
      scheduleAutoBottomPin();
      return;
    }
    if (pinnedToBottomRef.current || isNearBottom()) {
      scheduleAutoBottomPin();
    }
  }, [currentSessionId, entries.length, isNearBottom, scheduleAutoBottomPin, scrollFollowSignature, viewMode]);

  useEffect(() => {
    if (!revealMessage || revealMessage.nonce === revealedNonceRef.current) return;
    if (revealMessage.sessionId !== currentSessionId) {
      if (observedRevealSessionRef.current === revealMessage.nonce) {
        revealedNonceRef.current = revealMessage.nonce;
        onMessageRevealHandled?.(revealMessage.nonce);
      }
      return;
    }
    observedRevealSessionRef.current = revealMessage.nonce;
    if (hidden || viewMode) return;
    followsHit.current = false;
    const entryIndex = "starRank" in revealMessage
      ? locateStar(entries, revealMessage.starRank)
      : entries.findIndex((entry) => "messageId" in entry && entry.messageId === revealMessage.messageId);
    if (entryIndex < 0) {
      revealedNonceRef.current = revealMessage.nonce;
      onMessageRevealHandled?.(revealMessage.nonce);
      return;
    }
    cancelAutoBottomPin();
    pinnedToBottomRef.current = false;
    const navigation = windowNavigation(scrollViewportRef.current);
    if (navigation) {
      navigation.around(entryIndex, true);
      revealedNonceRef.current = revealMessage.nonce;
      onMessageRevealHandled?.(revealMessage.nonce);
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      const viewport = scrollViewportRef.current;
      const target = viewport?.querySelector<HTMLElement>(`[data-chat-entry-index="${entryIndex}"]`);
      if (!target) return;
      target.scrollIntoView({ behavior: "auto", block: "center" });
      revealedNonceRef.current = revealMessage.nonce;
      setShowJumpToBottom(!isNearBottom());
      saveScrollPosition(viewport);
      onMessageRevealHandled?.(revealMessage.nonce);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [cancelAutoBottomPin, currentSessionId, entries, hidden, isNearBottom, onMessageRevealHandled, revealMessage, saveScrollPosition, viewMode]);

  const handleJumpToEntry = useCallback((entryIndex: number) => {
    const navigation = windowNavigation(scrollViewportRef.current);
    if (navigation) {
      cancelAutoBottomPin();
      pinnedToBottomRef.current = false;
      navigation.around(entryIndex);
      return;
    }
    const el = scrollViewportRef.current?.querySelector<HTMLElement>(
      `[data-chat-entry-index="${entryIndex}"]`,
    );
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [cancelAutoBottomPin, scrollViewportRef]);

  return { scrollViewportRef, showJumpToBottom, scrollChatToBottom, handleJumpToEntry };
}
