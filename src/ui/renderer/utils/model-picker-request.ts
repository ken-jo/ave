/** A request to open one conversation's model list, kept until its composer is drawn. */
let requestedSessionId: string | null = null;
const listeners = new Set<() => void>();

/** Ask the conversation's composer to open its model list. Returns the onboarding registry key the open list registers. */
export function requestModelPicker(sessionId: string): string {
  requestedSessionId = sessionId;
  for (const listener of [...listeners]) listener();
  return modelPickerPresenceKey(sessionId);
}

export function modelPickerPresenceKey(sessionId: string | undefined): string {
  return `model-picker:${sessionId ?? ""}`;
}

/** The drawn composer's side: `open` runs for a request that names its conversation, one made earlier included. */
export function handleModelPickerRequests(sessionId: string | undefined, open: () => void): () => void {
  const take = () => {
    if (sessionId === undefined || requestedSessionId !== sessionId) return;
    requestedSessionId = null;
    open();
  };
  listeners.add(take);
  take();
  return () => { listeners.delete(take); };
}
