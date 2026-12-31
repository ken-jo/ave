import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import type { LiveChatHistory } from "../../../shared/chat-history-types.js";
import { transcriptPageCost } from "./transcript-budget.js";
import { isTurnStartEntry } from "../utils/classify-turn-entries.js";

type HistoryPage = NonNullable<LiveChatHistory["historyPage"]>;
type Address = HistoryPage & { cursor: string };
interface Slice extends Address { cost: number; entries: ChatEntry[] }
interface ReturnPage extends Address { next?: ReturnPage }

export interface HistoryWindow {
  sessionId: string;
  tail: HistoryPage;
  pages: Slice[]; // Earliest first. Live entries are owned by the stream, never by this cache.
  later?: ReturnPage; // Only cursors and bounds, nearest first.
  bytes: number;
}

export function openHistory(sessionId: string, tail?: HistoryPage): HistoryWindow | undefined {
  if (!tail?.before) return;
  return { sessionId, tail, pages: [], bytes: 0 };
}

export type Direction = "earlier" | "later";

export function historyCursor(window: HistoryWindow, direction: Direction) {
  return direction === "earlier" ? (window.pages[0] ?? window.tail).before : window.later?.cursor;
}

// A cursor was minted for a specific version of the original history. Re-read
// dropped pages with that same cursor, never by guessing the length of a turn.
export function moveHistory(
  window: HistoryWindow, direction: Direction, page: HistoryPage, entries: ChatEntry[], allowance: number,
  mountedEdge?: ChatEntry,
): HistoryWindow | undefined {
  const cursor = historyCursor(window, direction);
  if (!cursor || !entries.length || page.before === cursor) return;
  const earlier = direction === "earlier";
  const expected = window.later;
  if (!earlier && (!expected || expected.before !== page.before || expected.start !== page.start || expected.end !== page.end)) return;
  const edge = earlier ? (window.pages[0] ?? window.tail).start : window.pages.at(-1)?.end;
  if (edge !== undefined && edge !== (earlier ? page.end : page.start)) return;
  if (page.start !== undefined || page.end !== undefined) {
    if (page.start === undefined || page.end === undefined || !Number.isSafeInteger(page.start)
      || !Number.isSafeInteger(page.end) || page.start < 0 || page.end <= page.start
      || page.bytes !== page.end - page.start) return;
  }
  if (page.bytes !== undefined && (!Number.isSafeInteger(page.bytes) || page.bytes < 0)) return;
  const cost = transcriptPageCost(page.bytes ?? 512 * 1024);
  const next = { ...page, cursor, entries, cost };
  const pages = earlier ? [next, ...window.pages] : [...window.pages, next];
  let later = earlier ? window.later : window.later?.next;
  let bytes = window.bytes + cost;
  // In a detached window keep the mounted overscan plus one page on the far
  // side for immediate reversal. Near the live tail or without a matching
  // row (including a resume divider), evict only under budget pressure.
  let limit = pages.length;
  if (window.later && mountedEdge && pages.length > 2) {
    const contains = (slice: Slice) => slice.entries.includes(mountedEdge);
    const edgeIndex = earlier ? pages.findLastIndex(contains) : pages.findIndex(contains);
    if (earlier && edgeIndex >= 0) {
      // Shrink by at most one resident page per step out, so a short detour costs at most one extra read.
      limit = Math.max(edgeIndex + 2, window.pages.length - 1);
    } else if (edgeIndex > 0) {
      // On rejoining live history, a full turn before the mounted overscan
      // already buffers a reversal. Keep the extra page for a split turn
      // or a boundary at the first row, as well as throughout detached paging.
      const first = pages[edgeIndex].entries[0];
      const buffered = !later && first !== mountedEdge && isTurnStartEntry(first) && isTurnStartEntry(mountedEdge);
      limit = pages.length - edgeIndex + (buffered ? 0 : 1);
    }
  }
  // A single oversized turn must remain readable. Only that page is pinned
  // until the next move; a failed read never removes the current anchor.
  while ((bytes > allowance || pages.length > limit) && pages.length > 1) {
    const evicted = earlier ? pages.pop() : pages.shift();
    if (!evicted) break;
    bytes -= evicted.cost;
    if (earlier) {
      const { cursor, before, start, end } = evicted;
      later = { cursor, before, start, end, next: later };
    }
  }
  return { ...window, pages, later, bytes };
}

export function visibleHistory(live: ChatEntry[], window?: HistoryWindow): ChatEntry[] {
  if (!window?.pages.length) return live;
  const visible: ChatEntry[] = [];
  const header = live[0]?.kind === "session_resume" ? 1 : 0;
  if (header) visible.push(live[0]);
  for (const page of window.pages) {
    for (const entry of page.entries) visible.push(entry);
  }
  if (!window.later) for (let i = header; i < live.length; i++) visible.push(live[i]);
  return visible;
}
