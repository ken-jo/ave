import { useEffect } from "react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { announceReplyShown, hasDisplayedReply } from "../onboarding/guide-signals.js";

/** One conversation view's held first-reply credit: set when a turn of its stream succeeds, cleared when one ends otherwise. */
export interface FirstReplyCredit {
  pending: boolean;
  /** The credit was announced; the view drops it. */
  settle: () => void;
}

/**
 * Getting Started's first reply, for one conversation view. A turn that succeeded leaves the credit pending; it is announced
 * once the view is shown, the turn has stopped streaming and the reduced transcript holds an answer to the latest message.
 * A conversation covered by Settings or hidden behind another tile keeps the credit until the user returns to it.
 */
export function useFirstReplyCredit(
  credit: FirstReplyCredit,
  entries: readonly ChatEntry[],
  streaming: boolean,
  shown: boolean,
): void {
  const { pending, settle } = credit;
  useEffect(() => {
    if (!pending || !shown || streaming || !hasDisplayedReply(entries)) return;
    settle();
    announceReplyShown();
  }, [pending, settle, shown, streaming, entries]);
}
