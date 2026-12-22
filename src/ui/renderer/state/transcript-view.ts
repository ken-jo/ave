import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { isToolResultStubContent } from "../../../shared/tool-result-stub.js";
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
  capture?: TranscriptControl;
  prompt?: string;
  input?: Record<string, unknown>;
  reasoning?: string;
  growing?: boolean;
}

type UserRow = Extract<ChatEntry, { kind: "user" }>;

export function messageTarget(entries: ChatEntry[], row: UserRow) {
  const { text: original, messageId, awaitingHostId, createdAt } = row;
  const matches = (candidate: ChatEntry) => candidate.kind === "user" && (awaitingHostId
    ? createdAt !== undefined && candidate.createdAt === createdAt && candidate.text === original
    : messageId !== undefined && candidate.messageId === messageId);
  const index = entries.findIndex(matches);
  return { reference: new WeakRef(row), original, messageId,
    matches: entries[index] === row && index === entries.findLastIndex(matches) ? matches : undefined };
}

type MessageTarget = ReturnType<typeof messageTarget> & { suspended?: true };

// A replacement must be unique on both sides of the transition. A pending
// sibling can disprove an acknowledgement even though it has no id yet. A saved
// id is enough on its own: redaction rewrites the stored text of the same message.
export function resolveMessage(entries: ChatEntry[], target: MessageTarget) {
  const original = target.reference.deref();
  if (original) {
    const index = entries.indexOf(original);
    if (index >= 0) return original.text === target.original && original.messageId === target.messageId
      && index === entries.lastIndexOf(original) ? index : -1;
  }
  if (target.suspended || !target.matches) return -1;
  const index = entries.findIndex(target.matches);
  const row = entries[index];
  return row?.kind === "user" && row.messageId !== undefined && !row.awaitingHostId
    && row.injectHint !== "sub-agent"
    && index === entries.findLastIndex(target.matches) ? index : -1;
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

export type CapturedResultState =
  | { status: "loading" | "missing" }
  | { status: "loaded"; open: boolean; content?: string };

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
  captured?: CapturedResultState;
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

// Evict captured text before live overrides, settled flags and row errors.
// The one active draft is outside this budget.
export class TranscriptView {
  private readonly saved = new Map<string, SavedControl>();
  private bytes = 0;
  private activeTurn?: string;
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
    this.saved.clear();
    this.bytes = 0;
    this.activeTurn = undefined;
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

  private remove(key: string) {
    const prior = this.saved.get(key);
    if (!prior) return;
    this.saved.delete(key);
    this.bytes -= prior.bytes;
    this.notify(prior.owner);
  }

  private evictCapturedText(needed: number) {
    for (const item of this.saved.values()) {
      if (this.bytes + needed <= STATE_BYTES) break;
      const captured = item.captured;
      if (captured?.status !== "loaded" || !captured.content?.length) continue;
      const bytes = 2 * captured.content.length;
      item.bytes -= bytes;
      this.bytes -= bytes;
      item.captured = { status: "loaded", open: captured.open };
      this.notify(item.owner);
    }
  }

  private makeRoom(needed: number) {
    this.evictCapturedText(needed);
    for (const key of this.saved.keys()) {
      if (this.bytes + needed <= STATE_BYTES) break;
      this.remove(key);
    }
  }

  get retainedCount() {
    return this.saved.size;
  }

  private store(key: string, item: SavedControl) {
    if (this.closed) return false;
    this.remove(key);
    if (item.bytes > STATE_BYTES) return false;
    this.makeRoom(item.bytes);
    const captured = item.captured;
    if (captured?.status === "loaded" && captured.content !== undefined) {
      const withText = item.bytes + 2 * captured.content.length;
      if (withText <= STATE_BYTES) this.evictCapturedText(withText);
      if (this.bytes + withText <= STATE_BYTES) item.bytes = withText;
      else item.captured = { status: "loaded", open: captured.open };
    }
    this.saved.set(key, item);
    this.bytes += item.bytes;
    this.notify(item.owner);
    return item.captured === captured;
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
        if (control.capture) keep(control.capture, control.capture.key);
        if (control.calls) for (const call of control.calls) {
          const saved = this.saved.get(call.key);
          // An expanded inline call just acquired a parent. Open it once on that transition.
          if (saved?.owner === call.key && matches(saved, call) && !this.saved.has(control.key)) {
            this.store(control.key, snapshot(control, control.key));
          }
          keep(call, control.key);
          if (call.capture) keep(call.capture, call.capture.key);
        }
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

  editMessageId(entries: ChatEntry[], index: number, text: string) {
    const draft = this.draft;
    const id = draft?.target.messageId;
    if (this.closed || !draft || draft.text !== text || id === undefined || draft.target.suspended
      || index < 0 || resolveMessage(entries, draft.target) !== index
      || entries.some((row, i) => i !== index && row.kind === "user" && row.messageId === id)) return;
    return id;
  }

  edit(next?: Draft) {
    if (this.closed) return;
    const previous = this.draft;
    this.draft = next;
    if (previous?.target !== next?.target) this.notify("editor");
    if (next) this.notify(next.key);
  }

  captured(key: string) {
    return this.saved.get(key)?.captured;
  }

  saveCaptured(control: TranscriptControl, captured: CapturedResultState) {
    return this.store(control.key, { ...snapshot(control, control.key), captured });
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
        const callKey = JSON.stringify([key, tool.sourceGroupId ?? entry.groupId, tool.toolUseId, occurrence, tool.name, valueRevision(tool.input)]);
        const capture = window.ave?.env?.transcriptWindow && typeof tool.result === "string" && isToolResultStubContent(tool.result)
          ? { view, prompt, key: JSON.stringify([callKey, "capture", textRevision(tool.result)]) }
          : undefined;
        return { view, prompt, input: tool.input, key: callKey, capture };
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

export function useControlValue<T>(control: TranscriptControl, read: (view: TranscriptView, key: string) => T): T;
export function useControlValue<T>(control: TranscriptControl | undefined, read: (view: TranscriptView, key: string) => T): T | undefined;
export function useControlValue<T>(control: TranscriptControl | undefined, read: (view: TranscriptView, key: string) => T) {
  const view = control?.view;
  const key = control?.key;
  const subscribe = useCallback((notify: () => void) => view && key !== undefined ? view.subscribe(key, notify) : () => {}, [view, key]);
  const snapshot = () => view && key !== undefined ? read(view, key) : undefined;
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
