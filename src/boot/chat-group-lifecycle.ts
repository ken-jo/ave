import { MAX_CHAT_GROUPS } from "../contract/app-contract.js";
import type { ConversationLoop } from "../engine/conversation-loop.js";

const GROUP_ALLOCATION_WAIT_MS = 500;

export interface ChatGroupRecord {
  readonly document: AbortSignal;
  readonly tileId: string;
  readonly label: string;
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
  const lookup = (document: AbortSignal, tileId: string) =>
    [...records].find((record) => record.document === document && record.tileId === tileId);
  const hasCapacity = () => [...records].filter((record) => record.state !== "closed").length + 1 < MAX_CHAT_GROUPS;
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
    lookup,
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
