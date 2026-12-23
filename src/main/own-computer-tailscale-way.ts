import { requestOwnComputer } from "./own-computer-client.js";
import type { OwnComputerSender } from "./own-computer-sender.js";
import type { AnswerPeer, ComputerWay, PairedPeer, PeerAnswer, PeerRequest } from "./own-computer-way.js";

/** For the listener, which has checked the key and the account of this pairing. */
export type AnswerPaired = (pairingId: string, request: PeerRequest) => Promise<PeerAnswer>;

/** Through Tailscale Serve: the sender shows its pairing key inside HTTPS, and the listener checks it with the account. */
export function createTailscaleWay({ access, address, permitted }: Pick<OwnComputerSender, "access"> & Pick<ComputerWay, "address"> & {
  /** Null for a paired computer that may not hand over work. */
  readonly permitted: (computerId: string) => PairedPeer | null;
}): ComputerWay & { readonly answer: AnswerPaired } {
  let answerPeer: AnswerPeer | undefined;
  return {
    address,
    async send(computerId, request) {
      const target = await access(computerId);
      return target && requestOwnComputer(target.origin, request, target.key);
    },
    receive(answer) { answerPeer = answer; },
    async answer(pairingId, request) {
      const peer = permitted(pairingId);
      if (!peer) return { status: 403, body: { ok: false, error: "work-not-permitted" } };
      return await answerPeer?.(peer, request) ?? { status: 503, body: { ok: false, error: "unavailable" } };
    },
  };
}
