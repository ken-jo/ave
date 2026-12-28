import { refusedFromAfar } from "../utils/main-window-role.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import {
  DEFAULT_PROCESSING_DISPLAY_LEVEL,
  type ProcessingDisplayLevel,
} from "../../../shared/processing-display-level.js";
import { useTranscriptTurns } from "./use-transcript-turns.js";
import { searchBlockEnd, transcriptFinder } from "../state/transcript-find.js";
import { matchesShortcut } from "./use-shortcuts.js";

const EMPTY_ENTRIES: ChatEntry[] = [];

interface SearchVisibility {
  processingDisplayLevel?: ProcessingDisplayLevel;
  streaming?: boolean;
}

/** Unified search hook. Owns: Ctrl/Cmd+F open state, query + case toggle, current-conversation match index list, and
 * navigation callbacks. Global keydown listener registers on mount / cleans up on unmount. */
export function useSearch(
  entries: ChatEntry[],
  {
    processingDisplayLevel = DEFAULT_PROCESSING_DISPLAY_LEVEL,
    streaming = false,
  }: SearchVisibility = {},
) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [matchIdx, setMatchIdx] = useState(0);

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

  const turns = useTranscriptTurns(query ? entries : EMPTY_ENTRIES, streaming);
  const [extended, setExtended] = useState(false);
  const find = useMemo(() => transcriptFinder(query, caseSensitive, processingDisplayLevel, extended),
    [query, caseSensitive, processingDisplayLevel, extended]);
  const [scan, setScan] = useState<{ find: typeof find; start: number; first: typeof turns[number] }>();
  const first = turns[0];
  const start = scan?.find === find && scan.first === first ? Math.min(turns.length, scan.start) : 0;
  const end = useMemo(() => {
    return query ? searchBlockEnd(turns, start, extended) : 0;
  }, [query, turns, start, extended]);
  useEffect(() => {
    if (!query || end >= turns.length) return;
    const frame = window.requestAnimationFrame(() => setScan({ find, first, start: end }));
    return () => window.cancelAnimationFrame(frame);
  }, [find, first, end, turns.length, query]);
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
  const toggleExtended = useCallback(() => {
    setExtended(value => !value);
    setMatchIdx(0);
  }, []);

  useEffect(() => {
    if (matchIdx >= matches.length) setMatchIdx(0);
  }, [matches, matchIdx]);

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
    setMatchIdx((i) => (matches.length === 0 ? 0 : (i + 1) % matches.length));
  }, [matches.length]);

  const prevMatch = useCallback(() => {
    setMatchIdx((i) => (matches.length === 0 ? 0 : (i - 1 + matches.length) % matches.length));
  }, [matches.length]);

  const jumpToMatch = useCallback((index: number) => {
    if (matches.length === 0) {
      setMatchIdx(0);
      return;
    }
    const next = Math.max(0, Math.min(index, matches.length - 1));
    setMatchIdx(next);
    setOpen(true);
  }, [matches.length]);

  return {
    open,
    query,
    caseSensitive,
    matches,
    matchSet,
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
