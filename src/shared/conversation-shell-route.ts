export type ConversationShellRoute = "contained" | "host";

export type ConversationShellRouteBlocker = "workload-broker-active" | "environment-forced" | "home-trust-pending" | "session-authority-withheld";
export type ConversationShellRouteStatus = {
  readonly sessionId: string;
  readonly route: ConversationShellRoute;
  readonly availability: "available" | "hidden" | ConversationShellRouteBlocker;
};

export type ConversationShellRouteResult =
  | { readonly ok: true; readonly status: ConversationShellRouteStatus }
  | { readonly ok: false; readonly error: "unauthorized-frame" | "session-changed" | "invalid-conversation-shell-route"
      | "conversation-shell-route-unavailable" | "user-keyboard-required" | ConversationShellRouteBlocker };
