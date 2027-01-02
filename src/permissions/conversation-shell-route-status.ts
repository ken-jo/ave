import { isAveHomeTrustPendingAtBoot } from "../shared/ave-home-trust.js";
import type { RemoteControllerAuthority } from "../shared/chat-origin.js";
import type { ConversationShellRouteStatus } from "../shared/conversation-shell-route.js";
import { envForcedValueForSettingsPath } from "../shared/env-backed-settings.js";
import type { PermissionManager } from "./permission-manager.js";
import { isShellSandboxRequestedAtBoot } from "./sandbox-capability.js";

/** What holds for the turns of whoever asks: a window here, one of another own computer, or the phone page. */
export function conversationShellRouteStatus(
  manager: Pick<PermissionManager, "conversationShellRoute" | "conversationShellRouteBlocker">,
  sessionId: string,
  controller?: RemoteControllerAuthority,
): ConversationShellRouteStatus {
  const supported = process.platform === "darwin" || process.platform === "linux";
  const blocker = manager.conversationShellRouteBlocker(sessionId);
  const availability = !supported ? "hidden"
    : blocker === "workload-broker-active" ? blocker
    : !isShellSandboxRequestedAtBoot() ? "hidden"
    : envForcedValueForSettingsPath("features.osToolSandbox") === true ? "environment-forced"
    : isAveHomeTrustPendingAtBoot() ? "home-trust-pending"
    : blocker ?? "available";
  return { sessionId, route: manager.conversationShellRoute(sessionId, controller), availability };
}
