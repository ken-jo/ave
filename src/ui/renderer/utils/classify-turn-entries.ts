import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { CONVERSATION_TITLE_MAX_CHARS, ownWords, truncateCodePoints } from "../../../shared/conversation-title.js";

/** True for entries that start a turn: user messages and imported overlay prompts. */
export function isTurnStartEntry(entry: ChatEntry | undefined): boolean {
  return entry?.kind === "user" || entry?.kind === "imported_trigger";
}

/** Workspace changes follow the latest visible user message, even before it gets a saved id. */
export function latestUserTurnKey(entries: readonly ChatEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.kind === "user") return entry.messageId ?? String(i);
  }
  return "";
}

/** The user message whose turn raised an approval created at `requestCreatedAt`, for the card's conversation line. Walks back to
 * that turn's start (`isTurnStartEntry`); an imported prompt, a sub-agent report or an empty row starting it names no message.
 * A turn start is not bounded by its stamp: a host-submitted or remote row is stamped by the renderer on arrival and can trail
 * the request it caused, and no later turn starts while this one waits on the approval. Rows injected into the running turn
 * (queued guidance, sub-agent reports) and an interrupt send are bounded: one that arrived after the request did not cause it. A resume row
 * ("Continue") is not the user's words, so the walk passes it to the interrupted turn's own message. Undefined means the
 * caller names the conversation instead. */
export function approvalTriggerMessage(entries: readonly ChatEntry[], requestCreatedAt: number): string | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (!entry) continue;
    if (!isTurnStartEntry(entry)) continue;
    // An MCP App's guidance card is stamped on delivery, like a queued row, and bears the same bound.
    if (entry.kind === "imported_trigger" && Date.parse(entry.importedAt) > requestCreatedAt) continue;
    if (entry.kind !== "user") return undefined;
    // An interrupt send starts the next turn, which begins after the pending request; it bears the same ceiling.
    const injected = entry.injectHint === "queue" || entry.injectHint === "sub-agent" || entry.injectHint === "interrupt";
    if (injected && entry.createdAt !== undefined && entry.createdAt > requestCreatedAt) continue;
    if (entry.resumesInterruptedTurn === true) continue;
    if (entry.injectHint === "sub-agent") return undefined;
    const text = ownWords(entry.text).replace(/\s+/g, " ").trim();
    return text ? truncateCodePoints(text, CONVERSATION_TITLE_MAX_CHARS) : undefined;
  }
  return undefined;
}

export type EntryClass = "intermediate" | "live" | "final";

export interface TurnEntryClassification {
  /** Index of the last turn-start entry (-1 if none). */
  lastTurnStartIdx: number;
  /** classified entry idx → its class. */
  entryClassMap: Map<number, EntryClass>;
  /** final entry idx → its owning turn-start idx. */
  finalTurnStartMap: Map<number, number>;
  /** classified entry idx → its owning turn-start idx. */
  entryTurnStartMap: Map<number, number>;
}

/** Only completed final entries get TurnActionBar; intermediate reasoning/tools/text collapse as one work group after
 * completion. */
export function classifyTurnEntries(
  activeEntries: ChatEntry[],
  streaming: boolean,
): TurnEntryClassification {
  // Last turn-start index: user messages and imported overlay prompts both own the assistant/tool/summary output that
  // follows them.
  let lastTurnStartIdx = -1;
  for (let k = activeEntries.length - 1; k >= 0; k--) {
    if (isTurnStartEntry(activeEntries[k])) { lastTurnStartIdx = k; break; }
  }

  const entryClassMap = new Map<number, EntryClass>();
  const finalTurnStartMap = new Map<number, number>(); // final idx → turn-start idx
  const entryTurnStartMap = new Map<number, number>(); // classified idx → turn-start idx

  let turnStart = -1;
  let assistants = 0;
  let work = 0;
  let summaries = 0;
  const isWork = (entry: ChatEntry | undefined) =>
    entry?.kind === "tool_group" || entry?.kind === "reasoning" || entry?.kind === "permission_review";

  const classifyTurn = (end: number) => {
    const myTurnStart = Math.max(0, turnStart);
    const isActiveTurnEntry = myTurnStart === lastTurnStartIdx && streaming;
    let hasPriorWork = false;
    for (let i = turnStart + 1; i < end; i++) {
      const entry = activeEntries[i];
      if (entry?.kind === "turn_summary") summaries--;
      if (entry?.kind === "assistant") {
        assistants--;
        const hasSubsequent = assistants + work > 0;
        if (entry.phase === "work") {
          entryClassMap.set(i, "intermediate");
        } else if ((entry.phase === "final" && !entry.streaming) || (!hasSubsequent && !isActiveTurnEntry)) {
          entryClassMap.set(i, "final");
          finalTurnStartMap.set(i, myTurnStart);
        } else {
          // The newest text of a running turn is most likely the answer: it is drawn where the answer stays, not among the
          // steps, so the end of the turn does not move it. It joins the steps once more work follows.
          const newest = isActiveTurnEntry && !hasSubsequent && entry.phase !== "status";
          entryClassMap.set(i, !newest && (isActiveTurnEntry || work > 0 || hasPriorWork) ? "intermediate" : "live");
        }
        entryTurnStartMap.set(i, myTurnStart);
      } else if (isWork(entry)) {
        work--;
        entryClassMap.set(i, assistants + work + summaries > 0 || isActiveTurnEntry ? "intermediate" : "live");
        entryTurnStartMap.set(i, myTurnStart);
        if (i > myTurnStart) hasPriorWork = true;
      }
    }
  };

  for (let i = 0; i < activeEntries.length; i++) {
    const entry = activeEntries[i];
    if (isTurnStartEntry(entry)) {
      classifyTurn(i);
      turnStart = i;
    } else if (entry?.kind === "assistant") {
      assistants++;
    } else if (entry?.kind === "turn_summary") {
      summaries++;
    } else if (isWork(entry)) {
      work++;
    }
  }
  classifyTurn(activeEntries.length);
  return { lastTurnStartIdx, entryClassMap, finalTurnStartMap, entryTurnStartMap };
}
