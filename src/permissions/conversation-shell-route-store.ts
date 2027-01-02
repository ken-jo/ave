import { ConversationShellRouteChangedError } from "./host-shell-execution-plan-issuance.js";
import type { ConversationShellRoute } from "../shared/conversation-shell-route.js";

export interface ConversationShellRouteSelection {
  readonly route: ConversationShellRoute;
  readonly invalidated: AbortSignal;
  isCurrent(): boolean;
  release(): void;
}

export class ConversationShellRouteStore {
  /** Who turned it off (the conversation itself, or a remote connection in it; see `PermissionManager.holdersFor`), with the conversation. */
  private readonly sessions = new Map<string, string>();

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

  get(holder: string): ConversationShellRoute {
    return this.sessions.has(holder) ? "host" : "contained";
  }

  set(sessionId: string, route: ConversationShellRoute, holder = sessionId): boolean {
    if (!sessionId.trim()) throw new Error("Conversation shell route requires a session");
    if (this.get(holder) === route) return false;
    if (route === "host") this.sessions.set(holder, sessionId);
    else if (route === "contained") this.sessions.delete(holder);
    else throw new Error("Invalid conversation shell route");
    this.invalidate(sessionId);
    return true;
  }

  clearMatching(matches: (holder: string) => boolean): boolean {
    let cleared = false;
    for (const [holder, sessionId] of this.sessions) {
      if (!matches(holder)) continue;
      this.sessions.delete(holder);
      this.invalidate(sessionId);
      cleared = true;
    }
    return cleared;
  }
}
