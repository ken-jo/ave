// Both ends of a core protocol channel inside one process. It carries the
// same frame strings a message port or stdio pipe would, delivered
// asynchronously and in order, so code above it cannot come to rely on
// synchronous delivery or shared object identity.
import { CoreProtocolError } from "./errors.js";
import { CORE_FRAME_BYTES_MAX, utf8ByteLength } from "./framing.js";
import type { CoreCloseReason, CoreTransport } from "./transport.js";

interface SharedState {
  closed: CoreCloseReason | undefined;
  closedBy: LoopbackTransport | undefined;
}

export class LoopbackTransport implements CoreTransport {
  readonly #shared: SharedState;
  #peer: LoopbackTransport | undefined;
  #frameListener: ((frame: string) => void) | undefined;
  #closeListener: ((reason: CoreCloseReason) => void) | undefined;
  /** Frames delivered before a listener was registered, held in order as a message port holds them. */
  readonly #queued: string[] = [];
  #closeNotified = false;

  private constructor(shared: SharedState) {
    this.#shared = shared;
  }

  /** Create two connected ends. */
  static pair(): [LoopbackTransport, LoopbackTransport] {
    const shared: SharedState = { closed: undefined, closedBy: undefined };
    const first = new LoopbackTransport(shared);
    const second = new LoopbackTransport(shared);
    first.#peer = second;
    second.#peer = first;
    return [first, second];
  }

  send(frame: string): void {
    if (this.#shared.closed) {
      throw new CoreProtocolError("channel-closed", `send after the channel closed (${this.#shared.closed.code})`);
    }
    if (typeof frame !== "string") {
      throw new CoreProtocolError("frame-malformed", `a transport carries frame strings, not ${typeof frame}`);
    }
    const peer = this.#peer as LoopbackTransport;
    queueMicrotask(() => peer.#receive(frame));
  }

  onFrame(listener: (frame: string) => void): void {
    if (this.#frameListener) throw new Error("LoopbackTransport.onFrame takes one listener");
    this.#frameListener = listener;
    for (const frame of this.#queued.splice(0)) this.#deliver(frame);
  }

  onClose(listener: (reason: CoreCloseReason) => void): void {
    if (this.#closeListener) throw new Error("LoopbackTransport.onClose takes one listener");
    this.#closeListener = listener;
    if (this.#shared.closed) this.#notifyClose();
  }

  close(reason: CoreCloseReason): void {
    if (this.#shared.closed) return;
    this.#shared.closed = reason;
    this.#shared.closedBy = this;
    const peer = this.#peer as LoopbackTransport;
    queueMicrotask(() => {
      this.#notifyClose();
      peer.#notifyClose();
    });
  }

  #receive(frame: string): void {
    if (this.#stoppedReading()) return;
    // The reader's own bound: only a writer that skipped the encoder can get here.
    const bytes = utf8ByteLength(frame);
    if (bytes > CORE_FRAME_BYTES_MAX) {
      this.close({ code: "payload-too-large", message: `received a ${bytes}-byte frame; the cap is ${CORE_FRAME_BYTES_MAX}` });
      return;
    }
    if (!this.#frameListener) {
      this.#queued.push(frame);
      return;
    }
    this.#deliver(frame);
  }

  #deliver(frame: string): void {
    if (this.#stoppedReading()) return;
    (this.#frameListener as (frame: string) => void)(frame);
  }

  /**
   * An end stops reading once it closed the channel itself. Frames the peer
   * sent before the peer closed are still delivered, in order, ahead of the
   * close notification: a send after close throws, so every queued frame
   * preceded it, as bytes written before a pipe closes still arrive.
   */
  #stoppedReading(): boolean {
    return this.#shared.closedBy === this;
  }

  #notifyClose(): void {
    if (this.#closeNotified || !this.#closeListener || !this.#shared.closed) return;
    this.#closeNotified = true;
    this.#closeListener(this.#shared.closed);
  }
}
