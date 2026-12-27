/** How two paired computers reach each other. Jobs know a computer by its pairing and nothing about the way. */

/** A paired computer that is permitted to hand over work, and whose request has been proven genuine. */
export interface PairedPeer {
  /** The pairing id, the same for every way. */
  readonly id: string;
  readonly name: string;
  readonly folders: readonly { readonly id: string; readonly name: string; readonly path: string }[];
  /** False for good once the permission or its connection ended, also when the computer is permitted again later. */
  readonly isCurrent: () => boolean;
}

/** Who may hand over work one way. A job outlives its request, so it is asked again for as long as the job runs. */
export interface WorkSource {
  /** Null once the permission or its connection ended. */
  peer(computerId: string): PairedPeer | null;
  /** The permission stands, but its way is not there since this start. Asks nothing about whether the other computer can be reached. */
  isAway?(computerId: string): boolean;
  /** The permission stands, but the person or the clock closed the way. */
  isClosed?(computerId: string): boolean;
  /** Calls at once when a permission, one of its folders or its connection ends. */
  subscribe(listener: () => void): void;
}

export interface PeerRequest {
  readonly method: "GET" | "POST";
  /** `/a2a/` (the folders, or giving the permission up), `/a2a/<folder id>`, or its agent card. */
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
  /**
   * To a paired computer, by pairing id. The way finds it and proves who sends. Null: no answer in time, though it may have
   * arrived and run. Sending a message again is therefore safe: its `messageId` starts a job once, also across sessions and restarts.
   */
  send(computerId: string, request: PeerRequest): Promise<PeerAnswer | null>;
  /** The way checks who asks and, if it encrypts, decrypts first; the answer goes back the same way. */
  receive(answer: AnswerPeer): void;
}
