import type { Direction } from "./history-window.js";
import { sentMessageControls } from "../utils/sent-message.js";
import { childControl, type TranscriptControl, type TranscriptView } from "./transcript-view.js";
import type { ScheduleRunRecord } from "../../../shared/routines-types.js";
import type { TranscriptTurn } from "../hooks/use-transcript-turns.js";
import { isTurnStartEntry } from "../utils/classify-turn-entries.js";

// The local snapshot already owns all entries. Cursors refer to absolute ranks
// in that snapshot, never to a recycled position in the mounted range.
export function locateTurn(turns: TranscriptTurn[], index: number) {
  let low = 0;
  let high = turns.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (turns[mid].start > index) high = mid;
    else low = mid + 1;
  }
  return Math.max(0, low - 1);
}

// Intermediate groups consume consecutive steps in one outer visit. In
// particular a timestamp on a swallowed assistant is not a schedule boundary.
function nextRecord(turn: TranscriptTurn, records: readonly ScheduleRunRecord[], cursor: number) {
  let grouped = false;
  for (const [i, entry] of turn.entries.entries()) {
    const step = turn.classes.get(i) === "intermediate";
    if (grouped && (step || (entry.kind === "ask_user_answer" && isTurnStartEntry(turn.entries[0])))) continue;
    grouped = step;
    if ((entry.kind === "user" || entry.kind === "assistant") && entry.createdAt !== undefined) {
      while (cursor < records.length && records[cursor].recordedAt < entry.createdAt) cursor++;
    }
  }
  return cursor;
}

export class LocalTranscriptRange {
  private turns: TranscriptTurn[] = [];
  private records?: readonly ScheduleRunRecord[];
  private readonly starts: number[] = [];
  private readonly triggers = new Map<string, number>();
  private duplicates = 0;

  private adjust(turn: TranscriptTurn, delta: number) {
    const first = turn.entries[0];
    if (first?.kind !== "imported_trigger") return;
    const count = (this.triggers.get(first.sessionId) ?? 0) + delta;
    if (count === 2 && delta === 1) this.duplicates++;
    if (count === 1 && delta === -1) this.duplicates--;
    if (count) this.triggers.set(first.sessionId, count);
    else this.triggers.delete(first.sessionId);
  }

  update(turns: TranscriptTurn[], records: readonly ScheduleRunRecord[] | undefined, replaced: (index: number) => void) {
    if (turns === this.turns && records === this.records) return;
    let changed = records !== this.records;
    for (let i = 0; i < Math.max(turns.length, this.turns.length); i++) {
      const prior = this.turns[i];
      if (turns[i] !== prior) {
        if (prior) this.adjust(prior, -1);
        if (turns[i]) this.adjust(turns[i], 1);
        // A turn that only grew keeps its measured height. Falling back to the estimate on every streamed frame would mount
        // the turns before it again. Message keys restart with the renderer, so the identity has to match too.
        if (turns[i]?.messageKey !== prior?.messageKey || turns[i]?.identity !== prior?.identity) replaced(i);
        changed = true;
      }
      if (changed && turns[i] && records?.length) {
        const cursor = this.starts[i] ?? 0;
        this.starts[i + 1] = cursor === records.length ? cursor : nextRecord(turns[i], records, cursor);
      }
    }
    this.turns = turns;
    this.records = records;
    this.starts.length = records?.length ? turns.length + 1 : 0;
  }

  get supported() { return this.duplicates === 0; }

  firstRecord(index: number) { return this.starts[index] ?? 0; }
}

// Yield mounted controls first. TranscriptView stops as soon as it has
// accounted for every saved row. No offscreen elements or subscriptions.
export function* offscreenControls(
  mounted: TranscriptControl[][], view: TranscriptView, turns: TranscriptTurn[],
  first: number, end: number, records?: readonly ScheduleRunRecord[],
) {
  yield* mounted;
  if (records) for (const { id, run, recordedAt } of records) {
    yield [{ view, key: JSON.stringify(["schedule", id, run.routineId, run.firedAt, recordedAt]) }];
  }
  for (let index = 0; index < turns.length; index++) {
    if (index >= first && index < end) continue;
    const { identity, classes, entries, active } = turns[index];
    const trigger = entries[0];
    if (trigger.kind === "user") yield sentMessageControls({ view, key: identity }, trigger.text);
    if (!classes.size && !active) continue;
    const prompt = trigger.kind === "user" ? trigger.text : trigger.kind === "imported_trigger" ? trigger.prompt : undefined;
    const shown = [...classes.values()];
    // Text of a running turn without steps keeps the start line; see renderTurn.
    const startLine = shown.length ? shown.includes("live") && !shown.includes("intermediate") : trigger.kind === "user";
    if (active && startLine) yield [childControl(view, identity, "active-start", 0, undefined, prompt)];
    let grouped = false;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const step = classes.get(i) === "intermediate";
      if (step && !grouped) yield [childControl(view, identity, "work", i, undefined, prompt)];
      grouped = step || (grouped && entry.kind === "ask_user_answer" && isTurnStartEntry(trigger));
      if (entry.kind === "reasoning" || entry.kind === "tool_group") {
        yield [childControl(view, identity, entry.kind === "reasoning" ? "reasoning" : "tools", i, entry, prompt)];
      }
    }
  }
}

interface Navigation {
  pinned(): boolean;
  mountedEdge?(direction: Direction): TranscriptTurn["entries"][number] | undefined;
  preparePage?(applying: boolean, direction: Direction): boolean;
  around(index: number, reveal?: boolean): void;
  latest(): void;
}
const navigation = new WeakMap<HTMLElement, Navigation>();
export function windowNavigation(viewport: HTMLElement | null) {
  return viewport && navigation.get(viewport);
}
export function connectWindow(viewport: HTMLElement, target: Navigation) {
  navigation.set(viewport, target);
  return () => { navigation.delete(viewport); };
}

interface TurnCost { index: number; bytes: number; siblings: number }
const budgets = new WeakMap<Document, Set<RenderBudget>>();

// The memo owns nodes, not history. Include a conservative allowance per
// sibling and charge the text that those nodes may keep alive after replacement.
export class RenderBudget {
  private costs = new Map<TranscriptTurn, TurnCost>();
  private bytes = 0;
  private siblings = 0;
  private document?: Document;
  constructor(private readonly cache: WeakMap<TranscriptTurn, unknown>) {}

  attach(document: Document) {
    const views = budgets.get(document) ?? new Set<RenderBudget>();
    this.document = document;
    views.add(this);
    budgets.set(document, views);
    this.balance(views);
    return () => {
      views.delete(this);
      this.document = undefined;
    };
  }

  // The cost ledger holds strong references. A replaced frame can never be
  // reused; only retain turns still present in the committed timeline.
  releaseReplaced(turns: readonly TranscriptTurn[]) {
    this.costs.forEach((cost, turn) => {
      if (turns[cost.index] !== turn) this.release(turn, cost);
    });
  }

  retain(turn: TranscriptTurn, index: number, siblings: number) {
    if (this.costs.has(turn)) return;
    let bytes = siblings * 2048;
    for (const entry of turn.entries) {
      if ("text" in entry && typeof entry.text === "string") bytes += entry.text.length * 2;
      if (entry.kind === "tool_group") {
        for (const tool of entry.tools) if (typeof tool.result === "string") bytes += tool.result.length * 2;
      }
    }
    this.costs.set(turn, { index, bytes, siblings });
    this.bytes += bytes;
    this.siblings += siblings;
    const views = this.document && budgets.get(this.document);
    this.trim(this.limit(views?.size ?? 1));
  }

  private limit(count: number) {
    return Math.min(8 * 1024 * 1024, 24 * 1024 * 1024 / count);
  }

  private balance(views: Set<RenderBudget>) {
    for (const view of views) view.trim(this.limit(views.size));
  }

  private release(turn: TranscriptTurn, size: TurnCost) {
    this.bytes -= size.bytes;
    this.siblings -= size.siblings;
    this.costs.delete(turn);
    this.cache.delete(turn);
  }

  private trim(limit: number) {
    for (const [turn, size] of this.costs) {
      if (this.bytes <= limit && this.costs.size <= 128 && this.siblings <= 512) break;
      this.release(turn, size);
    }
  }
}
