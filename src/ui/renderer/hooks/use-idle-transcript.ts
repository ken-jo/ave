import { type RefObject, useCallback, useEffect, useLayoutEffect, useState } from "react";
import { hasTranscriptSelection } from "../state/transcript-selection.js";
import type { TranscriptView } from "../state/transcript-view.js";
import { HISTORY_IDLE_MS } from "./use-earlier-messages.js";

interface IdleTranscript {
  view: TranscriptView;
  viewport: RefObject<HTMLElement | null>;
  historyProtection?: RefObject<(() => boolean) | null>;
  hidden: boolean;
  busy: boolean;
  readingHistory: boolean;
}

// Retire only the rendered rows. The tile keeps its subscriptions, composer,
// approvals, transcript controls and scroll container throughout the absence.
export function useIdleTranscript({ view, viewport, historyProtection, hidden, busy, readingHistory }: IdleTranscript) {
  const [parked, setParked] = useState<TranscriptView>();
  const protectedRows = useCallback(() => {
    const root = viewport.current;
    if (!root || busy || view.editing) return true;
    // A hidden viewport measures zero even if the reader was far from the end.
    if (hidden && (readingHistory || (view.scroll?.bottomGap ?? 0) > 1)) return true;
    return hasTranscriptSelection(root);
  }, [view, viewport, busy, hidden, readingHistory]);

  useLayoutEffect(() => {
    if (!historyProtection) return;
    historyProtection.current = protectedRows;
    return () => { historyProtection.current = null; };
  }, [historyProtection, protectedRows]);

  useEffect(() => {
    if (!hidden || busy || readingHistory) {
      setParked(undefined);
      return;
    }
    const timeout = window.setTimeout(() => {
      if (!protectedRows()) setParked(view);
    }, HISTORY_IDLE_MS);
    return () => window.clearTimeout(timeout);
  }, [view, hidden, busy, readingHistory, protectedRows]);
  return hidden && !busy && !readingHistory && parked === view;
}
