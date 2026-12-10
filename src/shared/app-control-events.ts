/** Main → renderer events for changes made through the app-control API, so open windows do what the sidebar does. */

export interface ChatSessionsDeletedEvent {
  /** Deleted conversations; `wasLoaded` says a chat group held the conversation when it was deleted. */
  sessions: Array<{ sessionId: string; wasLoaded: boolean }>;
}

export interface WorkspaceRootRemovedEvent {
  root: string;
}
