/** The authority a turn or window runs with for its admitted actor. Apart from the command port, whose imports reach the whole engine. */
import type { RemoteControllerAuthority } from "../shared/chat-origin.js";
import type { ConversationCommandActor } from "./conversation-command-port.js";

export function remoteControllerAuthorityFor(
  actor: ConversationCommandActor,
): RemoteControllerAuthority | undefined {
  if (actor.kind === "tailnet-controller") {
    return Object.freeze({
      kind: "tailnet-controller",
      actorId: actor.actorId,
      ...(actor.pairedShare === undefined
        ? {}
        : {
            pairedShare: actor.pairedShare,
            pairedShareGuard: actor.pairedShareGuard,
            ...(actor.remoteConnection && { remoteConnection: true as const }),
          }),
    });
  }
  if (actor.kind === "platform-bridge") {
    return Object.freeze({
      kind: "platform-bridge",
      actorId: actor.actorId,
      bridgeBinding: actor.bridgeBinding,
      bridgeGuard: actor.bridgeGuard,
    });
  }
  return undefined;
}
