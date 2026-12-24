import { bindRemoteControllerToSession, type RemoteControllerAuthority } from "../../shared/chat-origin.js";

/** The owner over one remote connection from another of their computers, bound to a conversation; `phone` leaves the connection's mark out. */
export function remoteConnectionFixture({ share = "share", phone = false } = {}) {
  const pairing = { current: true };
  const authority: RemoteControllerAuthority = {
    kind: "tailnet-controller", actorId: "tailnet:digest",
    pairedShare: { pairingId: "pair", pairingEpoch: 1, shareId: share, shareEpoch: 1, scope: "scope" },
    pairedShareGuard: { isCurrent: () => pairing.current, refreshCurrent: async () => pairing.current },
    ...(!phone && { remoteConnection: true as const }),
  };
  return { pairing, authority, in: (sessionId: string) => bindRemoteControllerToSession(authority, sessionId) };
}
