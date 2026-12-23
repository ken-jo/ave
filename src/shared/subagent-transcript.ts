import type { SerializedHistoryMessage } from "./chat-history.js";
import type { SubAgentModel } from "./subagent-events.js";

/** An owner-scoped read of one persisted child transcript. */
export interface SubAgentTranscriptRequest {
  originSessionId: string;
  childSessionId: string;
  /** Window-owned sidebar reads require persisted ownership, independent of the active tile. */
  scope?: "sidebar";
}

export type SubAgentTranscriptResult =
  | {
      ok: true;
      childSessionId: string;
      messages: SerializedHistoryMessage[];
      title?: string;
      spawnId?: string;
      originToolUseId?: string;
      model?: SubAgentModel;
    }
  | { ok: false; error?: string };
