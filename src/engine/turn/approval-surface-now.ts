import type { ApprovalSurface } from "../../shared/authorization-required.js";
import type { RemoteControllerAuthority } from "../../shared/chat-origin.js";
import type { ConversationLoopDeps } from "./types.js";

/**
 * Whether this turn has someone to ask, as of now. A host without a window has the person who sent the turn, for as long as the paired
 * page they sit at may answer. Read it at each call: the page can connect or leave while the turn runs.
 */
export function approvalSurfaceNow(
  deps: Pick<ConversationLoopDeps, "headless" | "approvalSurface" | "approvalGate">,
  sessionId: string,
  controller: RemoteControllerAuthority | undefined,
): ApprovalSurface {
  const surface = deps.approvalSurface;
  return surface === "unavailable" && deps.headless !== true
    && deps.approvalGate?.hasRemoteToolApprovalRecipient?.(sessionId, controller) === true ? "interactive" : surface;
}
