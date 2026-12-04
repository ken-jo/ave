import type { ConversationShellRoute } from "../shared/conversation-shell-route.js";

export class ConversationShellRouteStore {
  private readonly sessions = new Map<string, "host">();

  get(sessionId: string): ConversationShellRoute {
    return this.sessions.get(sessionId) ?? "contained";
  }

  set(sessionId: string, route: ConversationShellRoute): boolean {
    if (!sessionId.trim()) throw new Error("Conversation shell route requires a session");
    if (this.get(sessionId) === route) return false;
    if (route === "host") {
      this.sessions.set(sessionId, route);
      return true;
    }
    if (route === "contained") return this.sessions.delete(sessionId);
    throw new Error("Invalid conversation shell route");
  }

  clearMatching(matches: (sessionId: string) => boolean): boolean {
    let cleared = false;
    for (const sessionId of this.sessions.keys()) {
      if (matches(sessionId)) cleared = this.sessions.delete(sessionId) || cleared;
    }
    return cleared;
  }
}
