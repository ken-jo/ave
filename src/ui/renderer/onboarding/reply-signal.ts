import { TurnSignalTracker, type TurnStreamFrame } from "../accessibility-signal-engine.js";

/** The frames a reply tracker reads: the turn frames plus the assistant text that shows the reply on screen. */
export type ReplyStreamFrame = TurnStreamFrame & { text?: string; interrupted?: true };

/**
 * Follows one conversation stream (a pane's chat group or the side chat) and says when a turn ends with a reply the user saw:
 * assistant text arrived in that turn and it finished without an error, a stop, an interruption or a command route. A
 * terminal frame with no reply text before it earns nothing. Each stream needs its own tracker.
 */
export class ReplyShownTracker {
  private readonly turns: TurnSignalTracker;
  private repliedStream: number | null | undefined;

  constructor(streamKey: string) {
    this.turns = new TurnSignalTracker(streamKey);
  }

  observe(frame: ReplyStreamFrame): boolean {
    const streamId = typeof frame.streamId === "number" ? frame.streamId : null;
    if (frame.type === "text_delta" && typeof frame.text === "string" && frame.text.trim() !== "") {
      this.repliedStream = streamId;
    }
    const cue = this.turns.observe(frame);
    if (frame.type !== "done" && frame.type !== "error") return false;
    const replied = this.repliedStream !== undefined && (streamId === null || this.repliedStream === streamId);
    // Whatever the outcome, the next turn starts without reply text.
    this.repliedStream = undefined;
    return cue?.id === "turnFinished" && frame.interrupted !== true && replied;
  }
}

const listeners = new Set<() => void>();

/** A conversation in this window showed a finished reply. */
export function announceReplyShown(): void {
  for (const listener of [...listeners]) listener();
}

export function onReplyShown(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
