import { useMemo, useRef } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { classifyTurnEntries, isTurnStartEntry, type EntryClass } from "../utils/classify-turn-entries.js";

export interface TranscriptTurn {
  start: number;
  entries: ChatEntry[];
  classes: Map<number, EntryClass>;
  active: boolean;
  followsAnswer: boolean;
}

/** Keep only slices of the current timeline. A streamed replacement shares every earlier row by identity.
 * Check the whole prefix for edits, rewinds and late tool results before reusing a turn. */
export function useTranscriptTurns(entries: ChatEntry[], streaming: boolean): TranscriptTurn[] {
  const previous = useRef<TranscriptTurn[]>([]);
  return useMemo(() => {
    const turns: TranscriptTurn[] = [];
    let start = 0;
    do {
      const prior = previous.current[turns.length];
      const before = entries[start - 1];
      const followsAnswer = before?.kind === "assistant" && before.streaming !== true;
      if (prior?.start === start && prior.followsAnswer === followsAnswer) {
        const end = start + prior.entries.length;
        if ((end === entries.length || (end > start && isTurnStartEntry(entries[end])))
          && prior.active === (streaming && end === entries.length && isTurnStartEntry(entries[start]))
          && prior.entries.every((entry, i) => entry === entries[start + i])) {
          turns.push(prior);
          start = end;
          continue;
        }
      }
      let end = Math.min(start + 1, entries.length);
      while (end < entries.length && !isTurnStartEntry(entries[end])) end++;
      const active = streaming && end === entries.length && isTurnStartEntry(entries[start]);
      const slice = entries.slice(start, end);
      const { entryClassMap } = classifyTurnEntries(slice, active);
      turns.push({ start, entries: slice, classes: entryClassMap, active, followsAnswer });
      start = end;
    } while (start < entries.length);
    previous.current = turns;
    return turns;
  }, [entries, streaming]);
}
