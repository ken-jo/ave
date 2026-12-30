import { refusedFromAfar } from "../utils/main-window-role.js";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import {
  DEFAULT_PROCESSING_DISPLAY_LEVEL,
  type ProcessingDisplayLevel,
} from "../../../shared/processing-display-level.js";
import { useTranscriptTurns } from "./use-transcript-turns.js";
import { searchBlockEnd, transcriptFinder, type ToolExcerpts } from "../state/transcript-find.js";
import { matchesShortcut } from "./use-shortcuts.js";

const EMPTY_ENTRIES: ChatEntry[] = [];
const NOOP_UNSUBSCRIBE = () => {};

/** Lazy transcript subscription so window search only wakes on streamed deltas while a query is active. */
export interface TranscriptEntriesSource {
  subscribe: (listener: () => void) => () => void;
  read: () => readonly ChatEntry[];
}

function isEntriesSource(
  value: readonly ChatEntry[] | TranscriptEntriesSource,
): value is TranscriptEntriesSource {
  return !Array.isArray(value);
}

interface SearchVisibility {
  processingDisplayLevel?: ProcessingDisplayLevel;
  streaming?: boolean;
}

// Keep the timeline and page cursor out of the long-lived navigation callbacks.
// A new conversation can have the same number of matches as the old one.
function useSearchPages(
  entries: ChatEntry[],
  query: string,
  caseSensitive: boolean,
  extended: boolean,
  {
    processingDisplayLevel = DEFAULT_PROCESSING_DISPLAY_LEVEL,
    streaming = false,
  }: SearchVisibility,
) {
  const turns = useTranscriptTurns(query ? entries : EMPTY_ENTRIES, streaming);
  const { find, excerpts } = useMemo(() => {
    const excerpts: ToolExcerpts | undefined = extended ? new WeakMap() : undefined;
    return { excerpts, find: transcriptFinder(query, caseSensitive, processingDisplayLevel, extended, excerpts) };
  }, [query, caseSensitive, processingDisplayLevel, extended]);
  const [scan, setScan] = useState<{ find: typeof find; start: number; first: typeof turns[number] }>();
  const first = turns[0];
  const start = scan?.find === find && scan.first === first ? Math.min(turns.length, scan.start) : 0;
  const stale = !!scan && !start;
  const end = useMemo(() => {
    return query ? searchBlockEnd(turns, start, extended) : 0;
  }, [query, turns, start, extended]);
  useEffect(() => {
    if (!query || end >= turns.length) {
      // Shorter searches never schedule a replacement frame. Release an
      // obsolete cursor so it cannot keep the old conversation's first turn.
      if (stale) setScan(undefined);
      return;
    }
    const frame = window.requestAnimationFrame(() => setScan({ find, first, start: end }));
    return () => window.cancelAnimationFrame(frame);
  }, [find, first, end, turns.length, query, stale]);
  // Only extend a contiguous page from the same immutable timeline. A new
  // timeline can replace earlier hits even when the first turn survives.
  const published = useRef<{
    find: typeof find; turns: typeof turns; end: number; matches: number[]; matchSet: Set<number>;
  } | undefined>(undefined);
  const { matches, matchSet } = useMemo(() => {
    const prior = published.current;
    const extend = prior?.turns === turns && prior.find === find && prior.end === start;
    const added: number[] = [];
    for (let i = extend ? start : 0; i < end; i++) {
      for (const rank of find(turns[i])) added.push(rank);
    }
    if (extend && !added.length) return prior;
    const matches = extend ? prior.matches.concat(added) : added;
    return { matches, matchSet: new Set(matches) };
  }, [find, start, end, turns]);
  useEffect(() => {
    published.current = query && end < turns.length ? { find, turns, end, matches, matchSet } : undefined;
  }, [query, find, turns, end, matches, matchSet]);
  const progress = query && end < turns.length ? Math.floor(100 * end / turns.length) : undefined;
  return { matches, matchSet, progress, excerpts };
}

/** Unified search hook. Owns: Ctrl/Cmd+F open state, query + case toggle, current-conversation match index list, and
 * navigation callbacks. Global keydown listener registers on mount / cleans up on unmount. */
export function useSearch(
  entriesOrSource: readonly ChatEntry[] | TranscriptEntriesSource,
  visibility: SearchVisibility = {},
) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [matchIdx, setMatchIdx] = useState(0);

  const source = isEntriesSource(entriesOrSource) ? entriesOrSource : null;
  const activeSource = source !== null && query.length > 0 ? source : null;
  const subscribeEntries = useCallback(
    (listener: () => void) => (activeSource ? activeSource.subscribe(listener) : NOOP_UNSUBSCRIBE),
    [activeSource],
  );
  const readEntries = useCallback(
    () => (activeSource ? activeSource.read() : EMPTY_ENTRIES),
    [activeSource],
  );
  const subscribedEntries = useSyncExternalStore(subscribeEntries, readEntries, readEntries);
  const entries = isEntriesSource(entriesOrSource) ? subscribedEntries : entriesOrSource;

  // The search key (⌘F / Ctrl+F by default) opens the unified search surface.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (matchesShortcut("app.search", e)) {
        e.preventDefault();
        if (!refusedFromAfar()) setOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const [extended, setExtended] = useState(false);
  const { matches, matchSet, progress, excerpts } = useSearchPages(entries as ChatEntry[], query, caseSensitive, extended, visibility);
  const matchCount = matches.length;
  const toggleExtended = useCallback(() => {
    setExtended(value => !value);
    setMatchIdx(0);
  }, []);

  useEffect(() => {
    if (matchIdx >= matchCount) setMatchIdx(0);
  }, [matchCount, matchIdx]);

  const highlight = open ? query : "";

  const changeQuery = useCallback((v: string) => {
    setQuery(v);
    setMatchIdx(0);
  }, []);

  const toggleCase = useCallback(() => setCaseSensitive((v) => !v), []);

  const openOverlay = useCallback(() => setOpen(true), []);
  const toggleOverlay = useCallback(() => setOpen((v) => !v), []);
  const closeOverlay = useCallback(() => {
    setOpen(false);
    setQuery("");
  }, []);

  const nextMatch = useCallback(() => {
    setMatchIdx((i) => (matchCount === 0 ? 0 : (i + 1) % matchCount));
  }, [matchCount]);

  const prevMatch = useCallback(() => {
    setMatchIdx((i) => (matchCount === 0 ? 0 : (i - 1 + matchCount) % matchCount));
  }, [matchCount]);

  const jumpToMatch = useCallback((index: number) => {
    if (matchCount === 0) {
      setMatchIdx(0);
      return;
    }
    const next = Math.max(0, Math.min(index, matchCount - 1));
    setMatchIdx(next);
    setOpen(true);
  }, [matchCount]);

  return {
    open,
    query,
    caseSensitive,
    entries,
    matches,
    matchSet,
    excerpts,
    matchIdx,
    highlight,
    changeQuery,
    toggleCase,
    extended, toggleExtended, progress,
    openOverlay,
    toggleOverlay,
    closeOverlay,
    nextMatch,
    prevMatch,
    jumpToMatch,
  };
}
