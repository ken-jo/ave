// The transport seam of the core protocol. A transport carries frame strings
// only; framing, validation and method typing live above it.
import { CoreProtocolError, type CoreProtocolErrorCode } from "./errors.js";
import { decodeFrame, encodeFrame, type CoreOutboundFrame, type DecodedCoreFrame } from "./framing.js";
import type { CoreSender } from "./methods.js";

/** Why a channel closed: `closed` for an orderly close, otherwise the failure that ended it. */
export interface CoreCloseReason {
  readonly code: "closed" | CoreProtocolErrorCode;
  readonly message: string;
}

/**
 * One end of a channel that carries frame strings.
 *
 * - `send` throws `channel-closed` after either end closed.
 * - `onFrame` and `onClose` take one listener each; a second registration is a
 *   contract violation and throws.
 * - `close` is idempotent; both ends' close listeners run once with the first reason.
 */
export interface CoreTransport {
  send(frame: string): void;
  onFrame(listener: (frame: string) => void): void;
  onClose(listener: (reason: CoreCloseReason) => void): void;
  close(reason: CoreCloseReason): void;
}

/**
 * Frames over a {@link CoreTransport}: serializes outgoing frames through
 * {@link encodeFrame} and parses incoming ones through {@link decodeFrame}.
 *
 * `self` is the end this channel speaks for; incoming frames are checked
 * against what the other end may send. A frame that fails to decode ends the
 * channel with the decoder's code, as the reader rule requires; nothing
 * malformed is delivered and nothing is answered on a channel the peer has
 * shown it cannot speak.
 */
export class CoreFrameChannel {
  readonly #transport: CoreTransport;
  readonly #self: CoreSender;
  readonly #peer: CoreSender;

  constructor(transport: CoreTransport, self: CoreSender) {
    this.#transport = transport;
    this.#self = self;
    this.#peer = self === "main" ? "core" : "main";
  }

  /** Encode and send. Throws the encoder's error before anything reaches the transport. */
  send(frame: CoreOutboundFrame): void {
    this.#transport.send(encodeFrame(frame, this.#self));
  }

  onFrame(listener: (frame: DecodedCoreFrame) => void): void {
    this.#transport.onFrame((text) => {
      let decoded: DecodedCoreFrame;
      try {
        decoded = decodeFrame(text, this.#peer);
      } catch (error) {
        if (!(error instanceof CoreProtocolError)) throw error;
        this.#transport.close({ code: error.code, message: error.message });
        return;
      }
      listener(decoded);
    });
  }

  onClose(listener: (reason: CoreCloseReason) => void): void {
    this.#transport.onClose(listener);
  }

  close(reason: CoreCloseReason): void {
    this.#transport.close(reason);
  }
}
