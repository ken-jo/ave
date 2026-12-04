import { ConversationShellRouteChangedError } from "./host-shell-execution-plan-issuance.js";
import type { ConversationShellRoute } from "../shared/conversation-shell-route.js";

export interface ConversationShellRouteSelection {
  readonly route: ConversationShellRoute;
  readonly invalidated: AbortSignal;
  isCurrent(): boolean;
  release(): void;
}

export class ConversationShellRouteStore {
  private readonly sessions = new Map<string, "host">();

  private readonly selections = new Map<string, Set<AbortController>>();

  select(sessionId: string, readRoute: () => ConversationShellRoute): ConversationShellRouteSelection {
    const route = readRoute();
    const controller = new AbortController();
    const active = this.selections.get(sessionId) ?? new Set<AbortController>();
    this.selections.set(sessionId, active);
    active.add(controller);
    return {
      route,
      invalidated: controller.signal,
      isCurrent: () => !controller.signal.aborted && readRoute() === route,
      release: () => {
        active.delete(controller);
        if (active.size === 0 && this.selections.get(sessionId) === active) this.selections.delete(sessionId);
      },
    };
  }

  private invalidate(sessionId: string): void {
    const active = this.selections.get(sessionId);
    this.selections.delete(sessionId);
    for (const controller of active ?? []) controller.abort(new ConversationShellRouteChangedError());
  }

  get(sessionId: string): ConversationShellRoute {
    return this.sessions.get(sessionId) ?? "contained";
  }

  set(sessionId: string, route: ConversationShellRoute): boolean {
    if (!sessionId.trim()) throw new Error("Conversation shell route requires a session");
    if (this.get(sessionId) === route) return false;
    if (route === "host") this.sessions.set(sessionId, route);
    else if (route === "contained") this.sessions.delete(sessionId);
    else throw new Error("Invalid conversation shell route");
    this.invalidate(sessionId);
    return true;
  }

  clearMatching(matches: (sessionId: string) => boolean): boolean {
    let cleared = false;
    for (const sessionId of this.sessions.keys()) {
      if (!matches(sessionId)) continue;
      this.sessions.delete(sessionId);
      this.invalidate(sessionId);
      cleared = true;
    }
    return cleared;
  }
}
