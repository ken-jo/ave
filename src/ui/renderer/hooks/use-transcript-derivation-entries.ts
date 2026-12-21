import { useRef } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";

/** Retain positions for index-based derivations and ignore edits to entry kinds they never read. */
export function useTranscriptDerivationEntries(entries: ChatEntry[], kinds: readonly ChatEntry["kind"][]): ChatEntry[] {
  const previous = useRef(entries);
  const prior = previous.current;
  if (prior !== entries) {
    for (let i = 0; i < Math.max(prior.length, entries.length); i++) {
      const before = prior[i];
      const after = entries[i];
      if (before !== after && ((before && kinds.includes(before.kind)) || (after && kinds.includes(after.kind)))) {
        previous.current = entries;
        break;
      }
    }
  }
  return previous.current;
}
