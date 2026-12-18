import { useRef } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";

/** Retain positions for index-based derivations and ignore edits to entry kinds they never read. */
export function useTranscriptDerivationEntries(entries: ChatEntry[], kinds: readonly ChatEntry["kind"][]): ChatEntry[] {
  const previous = useRef(entries);
  if (previous.current !== entries &&
      (previous.current.length !== entries.length || entries.some((entry, index) => {
        const prior = previous.current[index];
        return prior !== entry && (kinds.includes(entry.kind) || (prior !== undefined && kinds.includes(prior.kind)));
      }))) {
    previous.current = entries;
  }
  return previous.current;
}
