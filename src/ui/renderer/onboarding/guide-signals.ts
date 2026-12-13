/**
 * What Getting Started counts as done, reported by the surfaces that showed it. A milestone is credited from what the user
 * saw, not from a store that also tracks what the agent targets.
 */
import type { ChatEntry } from "../../../lib/chat-stream-state.js";

/**
 * Getting Started's first reply, decided per transcript entry: an assistant answer with text, settled, that is not a status
 * line, a host notice, an error, an interrupted draft, a command result or a replayed history row, in a turn that is no longer
 * streaming and that nothing in it failed or was stopped (`turn` is every entry of that turn). The transcript draws a
 * `GuideShownMark` with each such answer, so the credit comes from the answer being on screen, whichever turn it belongs to.
 */
export function isSucceededAnswer(entry: ChatEntry, turn: readonly ChatEntry[], turnStreaming: boolean): boolean {
  return !turnStreaming
    && entry.kind === "assistant"
    && entry.text.trim() !== ""
    && entry.streaming !== true
    && entry.phase !== "status"
    && entry.route !== "command"
    && entry.systemNotice === undefined
    && entry.terminalError !== true
    && entry.interrupted !== true
    && entry.restored !== true
    && !turn.some((other) => other.kind === "assistant" && (other.terminalError === true || other.interrupted === true));
}

/** A small in-window channel: each pane, side panel or side chat says what the user was shown; Getting Started listens. */
function channel() {
  const listeners = new Set<() => void>();
  return {
    announce(): void {
      for (const listener of [...listeners]) listener();
    },
    listen(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const replyShown = channel();
const toolTabShown = channel();
const knowledgeViewShown = channel();

/** A conversation in this window showed a succeeded answer (see `isSucceededAnswer`). */
export const announceReplyShown = replyShown.announce;
export const onReplyShown = replyShown.listen;

/**
 * A terminal or browser tab was drawn: a pane showing the live surface (not the placeholder for a gone one), or a side panel
 * with the tab at its front. A parked or closed panel's front tab is not shown, even when it is the agent's target, so it is
 * not announced.
 */
export const announceToolTabShown = toolTabShown.announce;
export const onToolTabShown = toolTabShown.listen;

/** A pane drew the work board or the memory view. */
export const announceKnowledgeViewShown = knowledgeViewShown.announce;
export const onKnowledgeViewShown = knowledgeViewShown.listen;
