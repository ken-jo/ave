/**
 * Chat history reply contracts shared by main, preload and the renderer.
 *
 * Renderer-safe: no Node imports. Serialization lives in chat-history.ts, which reaches Node-only modules.
 */
import type { SerializedHistoryMessage } from "./chat-history.js";
import type { SessionKind } from "./session-lookup.js";
import type { SubAgentModel } from "./subagent-events.js";

/** A sub-agent row rebuilt from persisted metadata; live spawn events do not survive restart. */
export interface RestoredSubAgentRow {
  spawnId: string;
  childSessionId: string;
  title: string;
  modifiedAt: string;
  taskState?: string;
  toolUseId?: string;
  model?: SubAgentModel;
}

/** The active loop's history. A refused read gets {@link RefusedChatHistory} instead. */
export interface LiveChatHistory {
  /** Display only. Use the opaque cursor for reads. Byte bounds identify adjacent pages and account for retained data. */
  historyPage?: { before?: string; start?: number; end?: number; bytes?: number };
  /** Only the in-flight replay on this surface. The messages already reflect any accepted replacement. */
  replay?: { streamId: number; state: "pending" | "accepted" };
  /** What a running answer has shown since its last finished step, for a tile that opens the conversation now. */
  live?: { readonly streamId: number; readonly frames: readonly Record<string, unknown>[] };
  sessionId: string;
  sessionTitle?: string;
  sessionKind: SessionKind;
  routineId?: string | null;
  routineTitle?: string | null;
  projectRoot?: string | null;
  projectName?: string | null;
  /** Live bindings only; persisted metadata cannot tell the default workspace apart. */
  projectIsDefault?: boolean;
  restoredSubAgents?: RestoredSubAgentRow[];
  messages: SerializedHistoryMessage[];
}

/** A live history refusal carries only its error code. */
export interface RefusedChatHistory {
  ok: false;
  error: "unauthorized-frame" | "chat-group-limit-reached" | "chat-group-closed";
}

/** What the getHistory channel returns: the live history, or the refusal for an unavailable address. */
export type LiveChatHistoryReply = LiveChatHistory | RefusedChatHistory;

export function isRefusedChatHistory(reply: LiveChatHistoryReply): reply is RefusedChatHistory {
  return "ok" in reply && reply.ok === false;
}

/** A saved session's history; refusals and unreadable sessions keep `ok: false` with no messages. */
export interface SavedChatHistory {
  historyPage?: LiveChatHistory["historyPage"];
  ok: boolean;
  error?: "unauthorized-frame";
  sessionTitle?: string;
  sessionKind?: SessionKind;
  routineId?: string;
  routineTitle?: string;
  routineFiredAt?: string;
  projectRoot?: string;
  projectName?: string;
  restoredSubAgents?: RestoredSubAgentRow[];
  messages: SerializedHistoryMessage[];
  /** Chars in the rolling summary preamble applied to this session. 0 = no preamble. */
  preambleChars?: number;
}

export type ChatNewReply = { ok: true } | {
  ok: false;
  error: RefusedChatHistory["error"] | "invalid-chat-new-options" | "project-not-allowed" | "streaming-active" | "queue-not-empty";
};

export function isChatNewResetUnavailable(error: Extract<ChatNewReply, { ok: false }>["error"]): boolean {
  return error === "streaming-active" || error === "queue-not-empty";
}

export interface ChatNewOptions {
  /** Keep the primary window resume target when New Chat automatically selects its tile. */
  preserveResumeTarget?: boolean;
  /** The composer's project chooser replaces an empty chat; the model picked there goes along. */
  keepsPickedModel?: boolean;
}

/** A tile lost its conversation to another one, or got one that was shown elsewhere. */
export interface ChatGroupMoved {
  readonly chatGroupId: string;
  readonly sessionId: string;
  /** Set for the tile that lost it: the paired computer that has it now, null for the computer it runs on. */
  readonly movedTo?: { readonly computer: string | null };
}
