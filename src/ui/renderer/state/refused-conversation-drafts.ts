import type { Attachment } from "../types/attachments.js";

export interface RefusedConversationDraft {
  id: number;
  question: string;
  appSource?: string;
  attachments: Attachment[];
  error?: string;
  releaseAttachments: () => void;
}

const EMPTY_DRAFTS: readonly RefusedConversationDraft[] = [];
const draftsBySession = new Map<string, readonly RefusedConversationDraft[]>();
const pendingBySession = new Map<string, Set<number>>();
const listeners = new Set<() => void>();
let lastDraftId = 0;

export function subscribeToRefusedDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getRefusedDrafts(sessionId: string): readonly RefusedConversationDraft[] {
  return draftsBySession.get(sessionId) ?? EMPTY_DRAFTS;
}

export function hasPendingQueueDraft(sessionId: string): boolean {
  return Boolean(pendingBySession.get(sessionId)?.size);
}

/** Track an admission until its host reply decides whether recovery is needed. */
export function trackQueueDraft(sessionId: string, draft: Omit<RefusedConversationDraft, "id" | "error">) {
  const id = ++lastDraftId;
  const pending = pendingBySession.get(sessionId) ?? new Set<number>();
  pending.add(id);
  pendingBySession.set(sessionId, pending);
  return (accepted: boolean, error?: string): void => {
    const recoverable = pending.delete(id);
    if (!pending.size && pendingBySession.get(sessionId) === pending) pendingBySession.delete(sessionId);
    if (accepted || !recoverable) {
      draft.releaseAttachments();
      return;
    }
    draftsBySession.set(sessionId, [...getRefusedDrafts(sessionId), { ...draft, id, error }]
      .sort((first, second) => first.id - second.id));
    for (const listener of listeners) listener();
  };
}

export function takeRefusedDraft(sessionId: string, id: number, canRestoreAppSource: boolean): RefusedConversationDraft | undefined {
  const drafts = getRefusedDrafts(sessionId);
  const draft = drafts.find(row => row.id === id);
  if (!draft || (draft.appSource !== undefined && !canRestoreAppSource)) return;
  const remaining = drafts.filter(row => row !== draft);
  if (remaining.length) draftsBySession.set(sessionId, remaining);
  else draftsBySession.delete(sessionId);
  for (const listener of listeners) listener();
  return draft;
}

const takenSessions = new Set<string>();
/** Another computer has this conversation now, or gave it back. A message that was still on its way there is refused after that. */
export function setConversationTaken(sessionId: string, taken: boolean): void {
  if (taken) takenSessions.add(sessionId);
  else takenSessions.delete(sessionId);
}

/** False while the conversation is still here: its own composer takes the message back. */
export function keepForNextComposer(sessionId: string, question: string, attachments: Attachment[]): boolean {
  if (!takenSessions.has(sessionId)) return false;
  trackQueueDraft(sessionId, { question, attachments, releaseAttachments: () => {} })(false);
  return true;
}

export function discardDeletedSessionDrafts(sessionId: string): void {
  // Pending paths stay held until the host has settled the outstanding command.
  pendingBySession.get(sessionId)?.clear();
  pendingBySession.delete(sessionId);
  const drafts = getRefusedDrafts(sessionId);
  if (!draftsBySession.delete(sessionId)) return;
  for (const draft of drafts) draft.releaseAttachments();
  for (const listener of listeners) listener();
}
