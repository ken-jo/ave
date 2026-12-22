import { useMemo, useRef } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { rowIdentity } from "../state/transcript-view.js";
import { classifyTurnEntries, isTurnStartEntry, type EntryClass } from "../utils/classify-turn-entries.js";

export interface TranscriptTurn {
  start: number;
  identity: string;
  occurrence: number;
  entries: ChatEntry[];
  classes: Map<number, EntryClass>;
  active: boolean;
  followsAnswer: boolean;
}

function triggerKey(entry: ChatEntry | undefined) {
  return entry && "messageId" in entry && entry.messageId
    ? JSON.stringify([entry.kind, entry.messageId]) : rowIdentity(entry, 0);
}

function sameEntries(turn: TranscriptTurn, entries: readonly ChatEntry[]) {
  for (let i = turn.entries.length - 1; i >= 0; i--) {
    if (turn.entries[i] !== entries[turn.start + i]) return false;
  }
  return true;
}

/** Keep only slices of the current timeline. A streamed replacement shares every earlier row by identity.
 * Check the whole prefix for edits, rewinds and late tool results before reusing a turn. */
export function useTranscriptTurns(entries: ChatEntry[], streaming: boolean): TranscriptTurn[] {
  const previous = useRef<TranscriptTurn[]>([]);
  return useMemo(() => {
    const turns: TranscriptTurn[] = [];
    let seen: Map<string, number> | undefined;
    let samePrefix = true;
    let start = 0;
    do {
      const prior = previous.current[turns.length];
      const trigger = entries[start];
      // The streaming suffix usually keeps its trigger. Count duplicate ids
      // only after a changed boundary, never rebuild a history map per delta.
      samePrefix = samePrefix && prior?.entries[0] === trigger;
      let occurrence: number;
      let identity: string;
      if (samePrefix && prior) {
        occurrence = prior.occurrence;
        identity = prior.identity;
      } else {
        if (!seen) {
          seen = new Map();
          for (const earlier of turns) seen.set(triggerKey(earlier.entries[0]), earlier.occurrence + 1);
        }
        const key = triggerKey(trigger);
        occurrence = seen.get(key) ?? 0;
        seen.set(key, occurrence + 1);
        identity = rowIdentity(trigger, occurrence);
      }
      const before = entries[start - 1];
      const followsAnswer = before?.kind === "assistant" && before.streaming !== true;
      if (prior?.start === start && prior.identity === identity && prior.followsAnswer === followsAnswer) {
        const end = start + prior.entries.length;
        if ((end === entries.length || (end > start && isTurnStartEntry(entries[end])))
          && prior.active === (streaming && end === entries.length && isTurnStartEntry(entries[start]))
          && sameEntries(prior, entries)) {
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
      turns.push({ start, identity, occurrence, entries: slice, classes: entryClassMap, active, followsAnswer });
      start = end;
    } while (start < entries.length);
    previous.current = turns;
    return turns;
  }, [entries, streaming]);
}
