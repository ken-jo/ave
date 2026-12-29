import { useRef } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";

/** Retain positions for index-based derivations and ignore edits to entry kinds they never read. */
export function useTranscriptDerivationEntries(entries: ChatEntry[], kinds: readonly ChatEntry["kind"][]): ChatEntry[] {
  const previous = useRef({ checked: entries, retained: entries, kinds });
  const { checked, retained: prior, kinds: priorKinds } = previous.current;
  // A shorter window must release removed pages even if none of their rows
  // contributed to this derivation.
  if (prior.length > entries.length || kinds.length !== priorKinds.length || kinds.some((kind, i) => kind !== priorKinds[i])) {
    previous.current = { checked: entries, retained: entries, kinds };
  } else if (checked !== entries) {
    // A streaming edit can leave the derived rows unchanged. Remember that the
    // current transcript was already compared when the draft alone rerenders.
    previous.current.checked = entries;
    for (let i = 0; i < Math.max(prior.length, entries.length); i++) {
      const before = prior[i];
      const after = entries[i];
      // Sliding a full history window can replace all rows without changing its length.
      if (before !== after && (before?.kind === "user" || (before && kinds.includes(before.kind)) || (after && kinds.includes(after.kind)))) {
        previous.current.retained = entries;
        break;
      }
    }
  }
  return previous.current.retained;
}
