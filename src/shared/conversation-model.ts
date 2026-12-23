import type { ActiveChatModel } from "./active-chat-model.js";
import type { ChatModelProjection, ReasoningRoute } from "./chat-model-projection.js";
import type { ConversationModelChoice, ModelPick } from "./orchestrator.js";

/** What a chat window shows about the model of one conversation. */
export interface ConversationModelView {
  sessionId: string;
  /** The model the next message goes to when the conversation has its own; null follows Settings. */
  own: {
    active: Exclude<ActiveChatModel, { kind: "none" }>;
    projection: ChatModelProjection;
    /** Null on a subscription, which has its own control. */
    reasoning: ReasoningRoute | null;
  } | null;
  pick: ModelPick | null;
  /** The orchestrator chooses here: it has, or it will with the first message. */
  automatic: boolean;
  /** Runs on the model for easy tasks, and a message that one cannot take goes to the hard one. */
  movesUp: boolean;
  /** What "Auto" does here: open its setup, take effect, or wait for a new conversation because this one started without it. */
  auto: "setup" | "ready" | "new-conversations";
  /** A model picked in the composer is for this conversation. False in an empty chat that nothing chooses for: there the pick changes
   * Settings, which the chat follows. */
  picksHere: boolean;
  /** The two sides, by name; `easy` is null while none is set. */
  hard: string;
  easy: string | null;
  /** Whether the next sub-agents get their model by their task; null while the orchestrator is off or the person picked the model here. */
  subAgentsByTask: boolean | null;
}

export type ConversationModelReadResult = { ok: true; view: ConversationModelView } | { ok: false; error: string };
export type ConversationModelSetResult = { ok: true } | { ok: false; error: string };
export interface ConversationModelRequest { sessionId: string; choice: ConversationModelChoice }
