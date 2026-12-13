/**
 * What Getting Started counts as done, reported by the surfaces that showed it. A milestone is credited from what the user
 * saw, not from a store that also tracks what the agent targets.
 */
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { TurnSignalTracker, type TurnStreamFrame } from "../accessibility-signal-engine.js";

/** The frames a reply tracker reads: the turn frames plus the interruption mark a stopped turn closes with. */
export type ReplyStreamFrame = TurnStreamFrame & { interrupted?: true };

/** How a turn of one conversation stream began or ended, for Getting Started's first reply. */
export type ReplyTurnOutcome = "started" | "succeeded" | "failed";

/**
 * Follows one conversation stream (a pane's chat group or the side chat) and says how each turn ended: `succeeded` when it
 * finished without an error, a stop, an interruption or a command route, `failed` when it ended any other way the turn
 * tracker reports. A new user message reports `started`, so credit an earlier turn left pending (one the user stopped, for
 * instance, reports no end) never lands on a later transcript. It does not decide whether a reply was shown; the transcript does (see `hasDisplayedReply`). Each stream
 * needs its own tracker.
 */
export class ReplyTurnTracker {
  private readonly turns: TurnSignalTracker;

  constructor(streamKey: string) {
    this.turns = new TurnSignalTracker(streamKey);
  }

  observe(frame: ReplyStreamFrame): ReplyTurnOutcome | null {
    const cue = this.turns.observe(frame);
    if (frame.type === "user_message") return "started";
    if (cue === null) {
      // A command route settles its turn without a cue; it is not a reply.
      return frame.type === "done" && frame.route === "command" ? "failed" : null;
    }
    return cue.id === "turnFinished" && frame.interrupted !== true ? "succeeded" : "failed";
  }
}

/**
 * The transcript, after the stream was reduced into it, shows an answer to the latest user message: a settled assistant
 * entry with text that is not a status line, a host notice, an error, an interrupted draft or a command result.
 */
export function hasDisplayedReply(entries: readonly ChatEntry[]): boolean {
  let latestUser = -1;
  entries.forEach((entry, index) => {
    if (entry.kind === "user") latestUser = index;
  });
  return entries.slice(latestUser + 1).some((entry) => entry.kind === "assistant"
    && entry.text.trim() !== ""
    && entry.streaming !== true
    && entry.phase !== "status"
    && entry.route !== "command"
    && entry.systemNotice === undefined
    && entry.terminalError !== true
    && entry.interrupted !== true
    && entry.restored !== true);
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

/** A conversation in this window showed a finished reply (see `useFirstReplyCredit`). */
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
