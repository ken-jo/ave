/** How two paired computers reach each other. Jobs know a computer by its pairing and nothing about the way. */

/** A paired computer that is permitted to hand over work, and whose request has been proven genuine. */
export interface PairedPeer {
  /** The pairing id, the same for every way. */
  readonly id: string;
  readonly name: string;
  readonly folders: readonly { readonly id: string; readonly name: string; readonly path: string }[];
  /** False once the permission or its connection ended. */
  readonly isCurrent: () => boolean;
}

export interface PeerRequest {
  readonly method: "GET" | "POST";
  /** `/a2a/<folder id>` or its agent card. */
  readonly path: string;
  readonly body?: unknown;
}

export interface PeerAnswer {
  readonly status: number;
  readonly body: unknown;
}

/** To a computer that may not hand over work, or no longer. */
export const WORK_NOT_PERMITTED: PeerAnswer = { status: 403, body: { ok: false, error: "work-not-permitted" } };

export type AnswerPeer = (peer: PairedPeer, request: PeerRequest) => Promise<PeerAnswer>;

export interface ComputerWay {
  /** Origin this computer answers under; goes into the agent card and is never fetched. Null while closed. */
  address(): string | null;
  /** To a paired computer, by pairing id. The way finds it and proves who sends. Null: no answer in time, though it may have arrived. */
  send(computerId: string, request: PeerRequest): Promise<PeerAnswer | null>;
  /** The way checks who asks and, if it encrypts, decrypts first; the answer goes back the same way. */
  receive(answer: AnswerPeer): void;
}
