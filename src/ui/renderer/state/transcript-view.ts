import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { textRevision, valueRevision } from "../utils/chat-entry-revision.js";
import { CHAT_BOTTOM_THRESHOLD_PX, type SavedChatScrollPosition } from "./chat-scroll-store.js";

interface ViewIdentity {
  tile: string;
  scope: string;
  lineage: string;
}

export interface TranscriptControl {
  view: TranscriptView;
  key: string;
  calls?: string[];
}

type Pin = "composition" | "drag" | "modal";
type ScheduleState = { pending: boolean; error?: string };
type UserRow = Extract<ChatEntry, { kind: "user" }>;

export function messageTarget(entries: ChatEntry[], row: UserRow) {
  return {
    reference: new WeakRef(row),
    original: row.text,
    messageId: row.messageId,
    createdAt: row.createdAt,
    pending: row.awaitingHostId === true,
    duplicate: entries.some(candidate => candidate !== row && candidate.kind === "user"
      && candidate.messageId === row.messageId),
  };
}

type MessageTarget = ReturnType<typeof messageTarget>;

// Duplicate ids have no durable occurrence number. Only the original object
// can identify one across a removal. A pending echo acquires its id once.
export function resolveMessage(entries: ChatEntry[], target: MessageTarget) {
  const original = target.reference.deref();
  let match = -1;
  for (const [index, row] of entries.entries()) {
    if (row.kind !== "user") continue;
    if (row === original) return row.text === target.original ? index : -1;
    if (target.duplicate && !target.pending) continue;
    const acknowledgement = target.pending && row.messageId !== undefined
      && row.createdAt === target.createdAt && !row.awaitingHostId;
    if (!acknowledgement && (target.messageId === undefined || row.messageId !== target.messageId)) continue;
    if (row.text !== target.original || row.injectHint === "sub-agent") continue;
    if (match !== -1) return -1;
    match = index;
  }
  return match;
}

type Draft = {
  target: MessageTarget;
  key: string;
  text: string;
  focus: boolean;
  caret?: { start: number; end: number; direction: "forward" | "backward" | "none" };
};

// Only display flags use compact fingerprints. Drafts, actions, focus and
// selection always compare the entire address. Grow buckets on demand so
// opening every historical group does not retain its row or tool strings.
class ExpansionFlags {
  private readonly buckets = new Map<number, { ids: BigUint64Array; used: number }>();

  private id(key: string) {
    let hash = 0xcbf29ce484222325n;
    for (let i = 0; i < key.length; i++) {
      hash = BigInt.asUintN(64, (hash ^ BigInt(key.charCodeAt(i))) * 0x100000001b3n);
    }
    return hash;
  }

  has(key: string) {
    if (!this.buckets.size) return false;
    const id = this.id(key);
    const bucket = this.buckets.get(Number(id & 1023n));
    if (!bucket) return false;
    const index = bucket.ids.indexOf(id);
    return index >= 0 && index < bucket.used;
  }

  toggle(key: string) {
    const id = this.id(key);
    const slot = Number(id & 1023n);
    const bucket = this.buckets.get(slot) ?? { ids: new BigUint64Array(1), used: 0 };
    const index = bucket.ids.indexOf(id);
    if (index >= 0 && index < bucket.used) {
      bucket.ids[index] = bucket.ids[--bucket.used];
      if (!bucket.used) this.buckets.delete(slot);
      else if (bucket.ids.length - bucket.used > 64) bucket.ids = bucket.ids.slice(0, bucket.used);
      return;
    }
    if (bucket.used === bucket.ids.length) {
      const grown = new BigUint64Array(bucket.used + 32);
      grown.set(bucket.ids);
      bucket.ids = grown;
    }
    bucket.ids[bucket.used++] = id;
    this.buckets.set(slot, bucket);
  }

  clear() {
    this.buckets.clear();
  }
}

// One instance per mounted tab binding. A repeated tile id never resurrects a closed view.
// Only exceptions are retained. No entry, rendered subtree or action callback is cached.
export class TranscriptView {
  private readonly expanded = new ExpansionFlags();
  private readonly live = new Set<string>();
  private activeTurn?: string;
  private readonly schedules = new Map<string, ScheduleState>();
  private readonly pins = new Map<Pin, string>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private draft?: Draft;
  private closed = false;
  scroll?: SavedChatScrollPosition;

  get active() { return !this.closed; }

  constructor(readonly document: Document, readonly identity: ViewIdentity) {}

  attach() {
    this.closed = false;
    const close = () => this.release();
    this.document.defaultView?.addEventListener("pagehide", close);
    return () => {
      this.document.defaultView?.removeEventListener("pagehide", close);
      close();
    };
  }

  release() {
    this.closed = true;
    this.expanded.clear();
    this.schedules.clear();
    this.live.clear();
    this.activeTurn = undefined;
    this.pins.clear();
    this.listeners.clear();
    this.draft = undefined;
    this.scroll = undefined;
  }

  subscribe(key: string, notify: () => void) {
    const listeners = this.listeners.get(key) ?? new Set();
    this.listeners.set(key, listeners);
    listeners.add(notify);
    return () => {
      listeners.delete(notify);
      if (!listeners.size) this.listeners.delete(key);
    };
  }

  private notify(key: string) {
    for (const notify of this.listeners.get(key) ?? []) notify();
  }

  mask(key: string, streaming = false, calls?: string[]) {
    if (streaming) return this.live.has(key) ? 1n : 0n;
    let mask = this.expanded.has(key) ? 1n : 0n;
    // Positions are a render snapshot only. A later call may sort before
    // an expanded one without changing which tool the user opened.
    if (calls) {
      for (const [index, call] of calls.entries()) {
        if (this.expanded.has(call)) mask |= 1n << BigInt(index + 1);
      }
    }
    return mask;
  }

  toggleCall(control: TranscriptControl, index: number) {
    const call = control.calls?.[index];
    if (this.closed || !call || control.view !== this) return;
    this.expanded.toggle(call);
    this.notify(control.key);
  }

  toggle(key: string, streaming = false) {
    if (this.closed) return;
    if (streaming) {
      if (!this.live.delete(key)) this.live.add(key);
    } else {
      this.expanded.toggle(key);
    }
    this.notify(key);
  }

  beginLive(key: string) {
    if (this.expanded.has(key)) this.toggle(key);
  }

  // Live groups are open by default. Discard the user's live override once,
  // even when the group itself is no longer mounted at completion.
  settle(nextTurn?: string) {
    if (nextTurn !== undefined && this.activeTurn === nextTurn) return;
    this.activeTurn = nextTurn;
    this.live.clear();
  }

  get editing() {
    return this.draft;
  }

  edit(next?: Draft) {
    if (this.closed) return false;
    const previous = this.draft;
    this.draft = next;
    if (previous?.target !== next?.target) this.notify("editor");
    if (next) this.notify(next.key);
    return true;
  }

  schedule(key: string) {
    return this.schedules.get(key);
  }

  start(key: string) {
    const previous = this.schedule(key);
    if (previous?.pending || this.closed) return;
    const request = { pending: true };
    this.schedules.set(key, request);
    this.notify(key);
    return (error?: string) => {
      if (this.schedule(key) !== request) return;
      if (error) this.schedules.set(key, { pending: false, error });
      else this.schedules.delete(key);
      this.notify(key);
    };
  }

  saveScroll(snapshot: SavedChatScrollPosition, preserve?: boolean) {
    if (this.closed || snapshot.sessionId !== this.identity.lineage) return;
    if (preserve && snapshot.bottomGap <= CHAT_BOTTOM_THRESHOLD_PX && this.scroll
      && this.scroll.bottomGap > CHAT_BOTTOM_THRESHOLD_PX && this.scroll.entryCount === snapshot.entryCount) return;
    this.scroll = snapshot;
  }

  pin(reason: Pin, key?: string) {
    if (this.closed) return;
    if (key) this.pins.set(reason, key);
    else this.pins.delete(reason);
  }

  isPinned(key: string) {
    return this.draft?.key === key || [...this.pins.values()].includes(key);
  }
}

export function useTranscriptView({ tile, scope, lineage }: ViewIdentity) {
  const view = useMemo(() => new TranscriptView(document, { tile, scope, lineage }), [tile, scope, lineage]);
  useLayoutEffect(() => view.attach(), [view]);
  return view;
}

export function rowIdentity(entry: ChatEntry | undefined, occurrence: number) {
  if (entry?.kind === "user" || entry?.kind === "assistant") {
    return JSON.stringify([entry.kind, entry.messageId ?? null, occurrence,
      entry.kind === "user" ? textRevision(entry.text) : entry.messageId ? null : entry.createdAt]);
  }
  if (entry?.kind === "imported_trigger") {
    return JSON.stringify([entry.kind, entry.messageId ?? entry.sessionId, occurrence, textRevision(entry.prompt)]);
  }
  return JSON.stringify([entry?.kind, occurrence]);
}

export function childControl(view: TranscriptView, turn: string, role: string, index: number, entry?: ChatEntry): TranscriptControl {
  let revision: unknown;
  if (entry?.kind === "tool_group") {
    revision = entry.groupId;
    if (role === "tools") {
      const key = JSON.stringify([turn, role, index, revision]);
      const seen = new Map<string, number>();
      const calls = entry.tools.toSorted((a, b) => a.displayOrder - b.displayOrder).map(tool => {
        const occurrence = seen.get(tool.toolUseId) ?? 0;
        seen.set(tool.toolUseId, occurrence + 1);
        return JSON.stringify([key, tool.toolUseId, occurrence, tool.name, valueRevision(tool.input)]);
      });
      return calls.length === 1 ? { view, key: calls[0] } : { view, key, calls };
    }
  } else if (entry?.kind === "reasoning") revision = textRevision(entry.text);
  else if (entry?.kind === "assistant") revision = entry.messageId;
  else if (entry?.kind === "permission_review") revision = entry.toolUseId;
  else if (entry?.kind === "ask_user_answer") revision = entry.sourceToolUseId;
  else if (entry?.kind === "checkpoint") revision = entry.compactNum;
  return { view, key: JSON.stringify([turn, role, index, revision]) };
}

export function useControlValue<T>({ view, key }: TranscriptControl, read: (view: TranscriptView, key: string) => T) {
  const subscribe = useCallback((notify: () => void) => view.subscribe(key, notify), [view, key]);
  const snapshot = () => read(view, key);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function useExpansion(control: TranscriptControl, streaming = false) {
  const { view, key, calls } = control;
  const mask = useControlValue(control, (owner, address) => owner.mask(address, streaming, calls));
  useLayoutEffect(() => {
    if (streaming) view.beginLive(key);
  }, [streaming, key, view]);
  const open = streaming !== Boolean(mask & 1n);
  const toggle = () => view.toggle(key, streaming);
  return { open, toggle, mask };
}
