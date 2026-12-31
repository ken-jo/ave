import { useRef } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";

// Several projections consume the same immutable transition. Neither array may keep the other alive.
const prefixes = new WeakMap<ChatEntry[], WeakMap<ChatEntry[], number>>();

export function sharedEntryCount(before: ChatEntry[], after: ChatEntry[]): number {
  if (before === after) return after.length;
  const limit = Math.min(before.length, after.length);
  if (!limit) return 0;
  let byPrevious = prefixes.get(after);
  const cached = byPrevious?.get(before);
  if (cached !== undefined) return cached;
  let count = 0;
  while (count < limit && before[count] === after[count]) count++;
  if (!byPrevious) {
    byPrevious = new WeakMap();
    prefixes.set(after, byPrevious);
  }
  byPrevious.set(before, count);
  return count;
}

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
    for (let i = sharedEntryCount(checked, entries); i < Math.max(checked.length, entries.length); i++) {
      const before = checked[i];
      const after = entries[i];
      if (before === after) continue;
      // Equal-length page swaps can discard large, finished payloads without a
      // user boundary. Only an in-flight replacement should keep the old text.
      const released = before?.kind === "user"
        || ((before?.kind === "assistant" || before?.kind === "reasoning") && !before.streaming)
        || (before?.kind === "tool_group" && before.status !== "running");
      if (released || (before && kinds.includes(before.kind)) || (after && kinds.includes(after.kind))) {
        previous.current.retained = entries;
        break;
      }
    }
  }
  return previous.current.retained;
}
