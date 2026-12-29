import { useMemo, useRef } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { rowIdentity } from "../state/transcript-view.js";
import { classifyTurnEntries, isTurnStartEntry, type EntryClass } from "../utils/classify-turn-entries.js";

export interface TranscriptTurn {
  start: number;
  identity: string;
  messageKey: string;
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

function sameEntries(turn: TranscriptTurn, entries: readonly ChatEntry[], start: number) {
  for (let i = turn.entries.length - 1; i >= 0; i--) {
    if (turn.entries[i] !== entries[start + i]) return false;
  }
  return true;
}

/** Stream frames share immutable entries. Check even the oldest one for late edits. */
export function sameEntryPrefix(before: readonly ChatEntry[], after: readonly ChatEntry[], count: number) {
  if (count > before.length || count > after.length) return false;
  for (let i = count - 1; i >= 0; i--) {
    if (before[i] !== after[i]) return false;
  }
  return true;
}

// The unchanged prefix already owns its keys. Match the rest once per
// boundary change, reserving surviving objects before considering replays.
function matchPreviousTurns(previous: TranscriptTurn[], prefix: number, entries: ChatEntry[], start: number) {
  const candidates = previous.slice(prefix);
  const starts: number[] = [];
  for (let i = start; i < entries.length; i++) {
    if (i === start || isTurnStartEntry(entries[i])) starts.push(i);
  }
  // A surviving prefix anchors appends on the left. For a rebuilt history
  // match ties from the right so prepended copies get fresh keys.
  const remaining = new Set(prefix ? candidates.reverse() : candidates);
  const incoming = new Set(prefix ? starts : starts.reverse());
  const matches = new Map<number, TranscriptTurn>();
  function match(address: (row: ChatEntry, current: boolean) => ChatEntry | string | undefined) {
    if (!remaining.size || !incoming.size) return;
    const buckets = new Map<ChatEntry | string, TranscriptTurn[]>();
    for (const turn of remaining) {
      const row = turn.entries[0];
      const key = row && address(row, false);
      if (key === undefined) continue;
      const bucket = buckets.get(key);
      if (bucket) bucket.push(turn);
      else buckets.set(key, [turn]);
    }
    for (const index of incoming) {
      const key = address(entries[index], true);
      const prior = key !== undefined && buckets.get(key)?.pop();
      if (!prior) continue;
      matches.set(index, prior);
      remaining.delete(prior);
      incoming.delete(index);
    }
  }
  // Exact text is part of the bucket key. Reserve saved rows before
  // acknowledgements, and acknowledgements before cloned pending rows.
  match(row => row);
  match(row => {
    if (row.kind === "user") return row.messageId === undefined ? undefined : JSON.stringify([row.kind, row.messageId, row.text]);
    if (row.kind === "imported_trigger") return JSON.stringify([row.kind, row.messageId ?? row.sessionId, row.prompt]);
    return rowIdentity(row, 0);
  });
  match((row, current) => row.kind === "user" && (current ? row.messageId !== undefined : row.awaitingHostId)
    ? `${row.createdAt}:${row.text}` : undefined);
  match(row => row.kind === "user" && row.messageId === undefined ? `${row.createdAt}:${row.text}` : undefined);
  return matches;
}

/** Keep only slices of the current timeline. A streamed replacement shares every earlier row by identity.
 * Check the whole prefix for edits, rewinds and late tool results before reusing a turn. */
export function useTranscriptTurns(entries: ChatEntry[], streaming: boolean): TranscriptTurn[] {
  const previous = useRef<{ turns: TranscriptTurn[]; entries: ChatEntry[] }>({ turns: [], entries: [] });
  const nextMessageKey = useRef(0);
  return useMemo(() => {
    const { turns: priorTurns, entries: priorEntries } = previous.current;
    // Include the final trigger in the comparison so the preceding boundary
    // still exists. The last turn itself must still handle streaming changes.
    const lastStart = priorTurns.at(-1)?.start ?? 0;
    let start = lastStart && sameEntryPrefix(priorEntries, entries, lastStart + 1) ? lastStart : 0;
    const turns = start ? priorTurns.slice(0, -1) : [];
    let seen: Map<string, number> | undefined;
    let moved: Map<number, TranscriptTurn> | undefined;
    let samePrefix = true;
    do {
      const prior = priorTurns[turns.length];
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
          if (turns.length < priorTurns.length) {
            moved = matchPreviousTurns(priorTurns, turns.length, entries, start);
          }
        }
        const key = triggerKey(trigger);
        occurrence = seen.get(key) ?? 0;
        seen.set(key, occurrence + 1);
        identity = rowIdentity(trigger, occurrence);
      }
      const retained = samePrefix ? prior : moved?.get(start);
      const messageKey = retained?.messageKey ?? (trigger ? `message-${nextMessageKey.current++}` : "empty");
      const before = entries[start - 1];
      const followsAnswer = before?.kind === "assistant" && before.streaming !== true;
      if (retained) {
        const end = start + retained.entries.length;
        if ((end === entries.length || (end > start && isTurnStartEntry(entries[end])))
          && retained.active === (streaming && end === entries.length && isTurnStartEntry(entries[start]))
          && sameEntries(retained, entries, start)) {
          // Page shifts change coordinates, but classification only uses the slice and active flag.
          turns.push(retained.start === start && retained.identity === identity && retained.followsAnswer === followsAnswer
            && retained.occurrence === occurrence ? retained : { ...retained, start, identity, occurrence, followsAnswer });
          start = end;
          continue;
        }
      }
      let end = Math.min(start + 1, entries.length);
      while (end < entries.length && !isTurnStartEntry(entries[end])) end++;
      const active = streaming && end === entries.length && isTurnStartEntry(entries[start]);
      const slice = entries.slice(start, end);
      const { entryClassMap } = classifyTurnEntries(slice, active);
      turns.push({ start, identity, occurrence, messageKey,
        entries: slice, classes: entryClassMap, active, followsAnswer });
      start = end;
    } while (start < entries.length);
    previous.current = { turns, entries };
    return turns;
  }, [entries, streaming]);
}
