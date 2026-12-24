/**
 * The one document engine session that waits for its conversation's next document after the last preview of that
 * conversation closed. Switching files closes the old preview just before the new one opens, and a new instance takes
 * seconds to start (owner decision, 2026-12-24). At most one session waits in the app, and only its own conversation can
 * take it again. Kept apart from the observation runtime so that a conversation's end can stop it without loading that.
 */
const STANDBY_MS = 60_000;

/** Ended conversations: a preview still open at that moment is released later and must not start a new wait. */
const endedConversations = new Set<string>();

let standby: { readonly sessionId: string; readonly timer: ReturnType<typeof setTimeout>; readonly stop: () => void } | undefined;

/** Ends the waiting session if its conversation matches. */
export function endDocumentEngineStandby(ended: (sessionId: string) => boolean): void {
  if (!standby || !ended(standby.sessionId)) return;
  const { timer, stop } = standby;
  standby = undefined;
  clearTimeout(timer);
  stop();
}

/** A conversation is over: its waiting session ends, and none waits for it again. */
export function endDocumentEngineConversation(sessionId: string): void {
  endedConversations.add(sessionId);
  endDocumentEngineStandby((waiting) => waiting === sessionId);
}

/** Lets the session wait; `stop` runs once, unless the conversation takes the session again first. */
export function keepDocumentEngineStandby(sessionId: string, stop: () => void): void {
  takeDocumentEngineStandby(sessionId);
  if (endedConversations.has(sessionId)) { stop(); return; }
  const timer = setTimeout(() => endDocumentEngineStandby((waiting) => waiting === sessionId), STANDBY_MS);
  timer.unref();
  standby = { sessionId, timer, stop };
}

/** A conversation uses the engine: its own waiting session is in use again, another conversation's ends. */
export function takeDocumentEngineStandby(sessionId: string): void {
  if (standby?.sessionId === sessionId) {
    clearTimeout(standby.timer);
    standby = undefined;
  }
  endDocumentEngineStandby(() => true);
}
