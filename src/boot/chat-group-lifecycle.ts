import { MAX_CHAT_GROUPS } from "../contract/app-contract.js";
import type { ConversationLoop } from "../engine/conversation-loop.js";

const GROUP_ALLOCATION_WAIT_MS = 500;

/** The tile that shows a conversation: which page, and which tile of it. */
export interface ChatGroupPlace {
  readonly document: AbortSignal;
  readonly tileId: string;
  readonly label: string;
}

/** A conversation keeps its loop when it moves to another tile; only the place changes. */
export interface ChatGroupRecord {
  document: AbortSignal;
  tileId: string;
  label: string;
  state: "allocated" | "active" | "retiring" | "closed";
  loop?: ConversationLoop;
  runtime?: unknown;
  seal?: (reason: string) => void;
  cleanup?: () => Promise<void>;
  attempt?: Promise<boolean>;
}

export class ChatGroupAddressError extends Error {
  constructor(readonly code: "chat-group-closed" | "chat-group-limit-reached") {
    super(code);
  }
}

export function createChatGroupLifecycle(createLoop: (label: string) => ConversationLoop) {
  const records = new Set<ChatGroupRecord>();
  /** The place of the main conversation, which has no record: its own tile, a tile it moved to, or none after another took its tile. */
  const main: { place: "home" | ChatGroupPlace | null } = { place: "home" };
  const lookup = (document: AbortSignal, tileId: string) =>
    [...records].find((record) => record.document === document && record.tileId === tileId);
  const hasCapacity = () => [...records].filter((record) => record.state !== "closed").length + (main.place === null ? 0 : 1) < MAX_CHAT_GROUPS;
  const isActive = (record: ChatGroupRecord) => record.state === "active" && !record.document.aborted;
  const finalize = (record: ChatGroupRecord) => {
    record.state = "closed";
    delete record.loop;
    delete record.runtime;
    delete record.cleanup;
    delete record.seal;
    if (record.document.aborted) records.delete(record);
  };
  const retire = (record: ChatGroupRecord, reason: string): Promise<boolean> => {
    if (record.attempt) return record.attempt;
    if (record.state === "closed") return Promise.resolve(false);
    const first = record.state !== "retiring";
    record.state = "retiring";
    const attempt = Promise.resolve().then(async () => {
      await record.cleanup?.();
      finalize(record);
      return true;
    }).finally(() => {
      delete record.attempt;
    });
    record.attempt = attempt;
    if (first) record.seal?.(reason);
    return attempt;
  };
  return {
    main,
    lookup,
    /** Shows the record's conversation in another tile, which nothing may hold. */
    move(record: ChatGroupRecord, { document, tileId, label }: ChatGroupPlace) {
      if (lookup(document, tileId)) throw new Error("chat-group-tile-taken");
      Object.assign(record, { document, tileId, label });
    },
    /** Gives the record's tile free for another conversation and ends its own. */
    evict(record: ChatGroupRecord, reason: string) {
      record.document = AbortSignal.abort();
      return retire(record, reason);
    },
    isActive,
    finalize,
    retire,
    held: () => [...records].filter((record) => record.loop !== undefined),
    active: () => [...records].filter(isActive),
    reserve(document: AbortSignal, tileId: string, label: string) {
      const existing = lookup(document, tileId);
      if (document.aborted || existing) throw new ChatGroupAddressError("chat-group-closed");
      if (!hasCapacity()) throw new ChatGroupAddressError("chat-group-limit-reached");
      const record: ChatGroupRecord = { document, tileId, label, state: "allocated" };
      records.add(record);
      try {
        record.loop = createLoop(label);
        return record;
      } catch (error) {
        records.delete(record);
        throw error;
      }
    },
    activate(record: ChatGroupRecord, runtime: unknown) {
      if (record.state !== "allocated" || record.document.aborted) throw new ChatGroupAddressError("chat-group-closed");
      if (!record.loop || !record.seal || !record.cleanup) throw new Error("Chat group runtime is incomplete");
      record.runtime = runtime;
      record.state = "active";
    },
    release(document: AbortSignal, tileId: string, label: string, reason: string) {
      const record = lookup(document, tileId);
      if (record) return retire(record, reason);
      if (!document.aborted) records.add({ document, tileId, label, state: "closed" });
      return Promise.resolve(false);
    },
    invalidate(document: AbortSignal, reason: string, onError: (error: unknown) => void) {
      for (const record of records) {
        if (record.document !== document) continue;
        if (record.state === "closed") records.delete(record);
        else void retire(record, reason).catch(onError);
      }
    },
    async reconcileCapacity(document: AbortSignal) {
      if (hasCapacity() || document.aborted) return;
      const pending = new Set<Promise<void>>();
      for (const record of records) {
        if (record.state !== "retiring") continue;
        const attempt = retire(record, "chat group capacity reconciliation");
        const settled = attempt.then(() => undefined, () => undefined).then(() => { pending.delete(settled); });
        pending.add(settled);
      }
      if (pending.size === 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let cancel: () => void = () => undefined;
      const deadline = new Promise<"expired">((resolve) => {
        cancel = () => resolve("expired");
        timer = setTimeout(cancel, GROUP_ALLOCATION_WAIT_MS);
        document.addEventListener("abort", cancel, { once: true });
      });
      try {
        while (pending.size > 0 && !hasCapacity() && !document.aborted) {
          if (await Promise.race([deadline, ...pending]) === "expired") return;
        }
      } finally {
        clearTimeout(timer);
        document.removeEventListener("abort", cancel);
      }
    },
  };
}

export type ChatGroupLifecycle = ReturnType<typeof createChatGroupLifecycle>;
