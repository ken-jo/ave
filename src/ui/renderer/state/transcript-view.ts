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
  calls?: TranscriptControl[];
  prompt?: string;
  input?: Record<string, unknown>;
  reasoning?: string;
  growing?: boolean;
}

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

// Account UTF-16 payloads plus a fixed allowance per exception. Reserve
// 512 KiB for the two selection endpoints, focus, caret and scroll metadata.
// Subscription lifetimes follow mounted controls, not retained row state.
const STATE_BYTES = 4 * 1024 * 1024 - 512 * 1024;
const RECORD_BYTES = 512;

interface SavedControl {
  bytes: number;
  owner: string;
  prompt?: string;
  input?: string;
  control?: WeakRef<TranscriptControl>;
  reasoning?: string;
  growing?: boolean;
  live?: boolean;
  schedule?: { error?: string };
}

// Inputs are JSON from the transcript. Serialize only on interaction or
// replay of a stateful address with a different immutable input object.
function snapshot(control: TranscriptControl, owner: string): SavedControl {
  const { prompt, reasoning, growing } = control;
  const input = JSON.stringify(control.input);
  const bytes = RECORD_BYTES + 2 * (control.key.length + owner.length
    + (prompt?.length ?? 0) + (input?.length ?? 0) + (reasoning?.length ?? 0));
  return { owner, bytes, prompt, input, reasoning, growing, control: new WeakRef(control) };
}

function matches(saved: SavedControl, control: TranscriptControl) {
  const original = saved.control?.deref();
  if (original === control) return true;
  if (saved.prompt !== control.prompt) return false;
  if (saved.reasoning !== control.reasoning
    && !(saved.growing && control.reasoning?.startsWith(saved.reasoning ?? ""))) return false;
  if (original && original.input === control.input) return true;
  return control.input ? saved.input === JSON.stringify(control.input) : saved.input === undefined;
}

function draftBytes(draft?: Draft) {
  return draft ? RECORD_BYTES + 2 * (draft.key.length + draft.text.length
    + draft.target.original.length + (draft.target.messageId?.length ?? 0)) : 0;
}

// A single eviction order covers live overrides, settled flags and row errors.
// An editor always has priority. No rendered subtree or callback is retained.
export class TranscriptView {
  private readonly saved = new Map<string, SavedControl>();
  private bytes = 0;
  private activeTurn?: string;
  private readonly listeners = new Map<string, Set<() => void>>();
  private draft?: Draft;
  private limitReached = false;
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
    this.saved.clear();
    this.bytes = 0;
    this.activeTurn = undefined;
    this.listeners.clear();
    this.draft = undefined;
    this.limitReached = false;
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

  private remove(key: string) {
    const prior = this.saved.get(key);
    if (!prior) return;
    this.saved.delete(key);
    this.bytes -= prior.bytes;
    this.notify(prior.owner);
  }

  private makeRoom(needed: number) {
    for (const key of this.saved.keys()) {
      if (this.bytes + needed <= STATE_BYTES) break;
      this.remove(key);
    }
  }

  get retainedCount() {
    return this.saved.size;
  }

  private store(key: string, item: SavedControl) {
    if (this.closed) return;
    this.remove(key);
    const needed = item.bytes + draftBytes(this.draft);
    if (needed > STATE_BYTES) return;
    this.makeRoom(needed);
    this.saved.set(key, item);
    this.bytes += item.bytes;
    this.notify(item.owner);
  }

  // Prune only on committed timeline changes. A filtered or unmounted
  // component has no authority to retire its row.
  retain(groups: Iterable<readonly TranscriptControl[]>) {
    if (!this.saved.size) return;
    const retired = new Set(this.saved.keys());
    const keep = (control: TranscriptControl, owner: string) => {
      const saved = this.saved.get(control.key);
      if (!saved || !matches(saved, control)) return;
      retired.delete(control.key);
      if (saved.owner !== owner || (saved.growing && (saved.reasoning !== control.reasoning || !control.growing))) {
        this.store(control.key, snapshot(control, owner));
      } else if (saved.control && saved.control.deref() !== control) {
        saved.control = new WeakRef(control);
      }
    };
    for (const controls of groups) {
      if (!retired.size) break;
      for (const control of controls) {
        keep(control, control.key);
        if (control.calls) for (const call of control.calls) keep(call, control.key);
      }
    }
    for (const key of retired) this.remove(key);
  }

  mask(control: TranscriptControl, streaming = false) {
    const open = (row: TranscriptControl) => {
      const saved = this.saved.get(row.key);
      return saved && !!saved.live === streaming && matches(saved, row);
    };
    let mask = open(control) ? 1n : 0n;
    if (control.calls) {
      for (const [index, call] of control.calls.entries()) {
        if (open(call)) mask |= 1n << BigInt(index + 1);
      }
    }
    return mask;
  }

  toggleCall(control: TranscriptControl, index: number) {
    const call = control.calls?.[index];
    if (call) this.toggle(call, false, control.key);
  }

  toggle(control: TranscriptControl, streaming = false, owner = control.key) {
    if (this.closed || control.view !== this) return;
    const saved = this.saved.get(control.key);
    if (saved && !!saved.live === streaming && matches(saved, control)) this.remove(control.key);
    else this.store(control.key, { ...snapshot(control, owner), live: streaming });
  }

  beginLive(key: string) {
    if (!this.saved.get(key)?.live) this.remove(key);
  }

  settle(nextTurn?: string) {
    if (this.activeTurn === nextTurn) return;
    this.activeTurn = nextTurn;
    for (const [key, value] of this.saved) if (value.live) this.remove(key);
  }

  get editing() {
    return this.draft;
  }

  get editLimitReached() {
    return this.limitReached;
  }

  edit(next?: Draft) {
    if (this.closed) return false;
    const overLimit = draftBytes(next) > STATE_BYTES;
    if (overLimit !== this.limitReached) {
      this.limitReached = overLimit;
      this.notify("edit-limit");
    }
    if (overLimit) return false;
    const previous = this.draft;
    this.makeRoom(draftBytes(next));
    this.draft = next;
    if (previous?.target !== next?.target) this.notify("editor");
    if (next) this.notify(next.key);
    return true;
  }

  schedule(key: string) {
    return this.saved.get(key)?.schedule?.error;
  }

  start(key: string) {
    const request = { bytes: RECORD_BYTES + 4 * key.length, owner: key, schedule: {} };
    this.store(key, request);
    return (error?: string) => {
      if (this.saved.get(key) !== request) return;
      if (error) this.store(key, { ...request, bytes: request.bytes + error.length * 2, schedule: { error } });
      else this.remove(key);
    };
  }

  saveScroll(snapshot: SavedChatScrollPosition, preserve?: boolean) {
    if (this.closed || snapshot.sessionId !== this.identity.lineage) return;
    if (preserve && snapshot.bottomGap <= CHAT_BOTTOM_THRESHOLD_PX && this.scroll
      && this.scroll.bottomGap > CHAT_BOTTOM_THRESHOLD_PX && this.scroll.entryCount === snapshot.entryCount) return;
    this.scroll = snapshot;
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

export function childControl(view: TranscriptView, turn: string, role: string, index: number, entry?: ChatEntry, prompt?: string): TranscriptControl {
  let revision: unknown;
  if (entry?.kind === "tool_group") {
    revision = entry.groupId;
    if (role === "tools") {
      const key = JSON.stringify([turn, role, index, revision]);
      const seen = new Map<string, number>();
      const calls = entry.tools.toSorted((a, b) => a.displayOrder - b.displayOrder).map(tool => {
        const occurrence = seen.get(tool.toolUseId) ?? 0;
        seen.set(tool.toolUseId, occurrence + 1);
        return { view, prompt, input: tool.input,
          key: JSON.stringify([key, tool.sourceGroupId, tool.toolUseId, occurrence, tool.name, valueRevision(tool.input)]) };
      });
      return calls.length === 1 ? calls[0] : { view, prompt, key, calls };
    }
  } else if (entry?.kind === "reasoning") {
    return { view, prompt, key: JSON.stringify([turn, role, index]), reasoning: entry.text, growing: entry.streaming };
  }
  else if (entry?.kind === "assistant") revision = entry.messageId;
  else if (entry?.kind === "permission_review") revision = [entry.groupId, entry.toolUseId];
  else if (entry?.kind === "ask_user_answer") revision = entry.sourceToolUseId;
  else if (entry?.kind === "checkpoint") revision = entry.compactNum;
  return { view, prompt, key: JSON.stringify([turn, role, index, revision]) };
}

export function useControlValue<T>({ view, key }: TranscriptControl, read: (view: TranscriptView, key: string) => T) {
  const subscribe = useCallback((notify: () => void) => view.subscribe(key, notify), [view, key]);
  const snapshot = () => read(view, key);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function useExpansion(control: TranscriptControl, streaming = false) {
  const { view, key } = control;
  const mask = useControlValue(control, owner => owner.mask(control, streaming));
  useLayoutEffect(() => {
    if (streaming) view.beginLive(key);
  }, [streaming, key, view]);
  const open = streaming !== Boolean(mask & 1n);
  const toggle = () => view.toggle(control, streaming);
  return { open, toggle, mask };
}
