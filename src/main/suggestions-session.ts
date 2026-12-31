// Wait for the transcript owner before staging a card or no row can receive it.
import type { MemoryManager } from "../memory/memory-manager.js";
import { SUGGESTIONS_SESSION_ID } from "../shared/suggestions-session.js";

export type SuggestionsSessionStore = { sessions: Pick<MemoryManager["sessions"], "touchSessionTranscript"> };

export async function stageInSuggestionsSession(store: SuggestionsSessionStore): Promise<void> {
  await store.sessions.touchSessionTranscript(SUGGESTIONS_SESSION_ID, { bump: true });
}

// Cards staged earlier are being handed to a window (a snapshot pull): the conversation must exist, but nothing new arrived, so its place in the list stays.
export async function ensureSuggestionsSession(store: SuggestionsSessionStore): Promise<void> {
  await store.sessions.touchSessionTranscript(SUGGESTIONS_SESSION_ID, { bump: false });
}
