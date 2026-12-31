import type { Readable, Writable } from "node:stream";
import { CoreProtocolError } from "../core-protocol/errors.js";
import { CORE_FRAME_BYTES_MAX } from "../core-protocol/framing.js";
import type { CoreCloseReason, CoreTransport } from "../core-protocol/transport.js";

const lost = { code: "peer-lost", message: "Core pipe closed" } as const;
const lf = 0x0a;

/** One private pipe pair per launch. Split at LF before decoding so a partial UTF-8 sequence is never replaced. */
export class StdioTransport implements CoreTransport {
  readonly #decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  #partial = Buffer.alloc(0);
  #used = 0;
  #receive?: (text: string) => void;
  #notify?: (reason: CoreCloseReason) => void;
  #closed?: CoreCloseReason;

  constructor(private readonly input: Readable, private readonly output: Writable) {
    input.pause();
    const fail = () => this.close(lost);
    input.on("error", fail).once("close", fail);
    output.on("error", fail).once("close", fail);
    input.once("end", () => {
      if (this.#used) this.close({ code: "frame-malformed", message: "Truncated core frame" });
      else fail();
    });
  }

  onClose(listener: (reason: CoreCloseReason) => void): void {
    if (this.#notify) throw new Error("StdioTransport.onClose takes one listener");
    this.#notify = listener;
    if (this.#closed) listener(this.#closed);
  }

  onFrame(listener: (text: string) => void): void {
    if (this.#receive) throw new Error("StdioTransport.onFrame takes one listener");
    this.#receive = listener;
    if (this.#closed) return;
    this.input.on("data", (bytes: Buffer) => this.#read(bytes)).resume();
  }

  #read(bytes: Buffer): void {
    let start = 0;
    while (!this.#closed && start < bytes.length) {
      const end = bytes.indexOf(lf, start);
      const part = bytes.subarray(start, end === -1 ? bytes.length : end);
      const size = this.#used + part.length;
      if (!size || size > CORE_FRAME_BYTES_MAX) {
        this.close({ code: size ? "payload-too-large" : "frame-malformed", message: "Invalid core frame length" });
        return;
      }
      if (end === -1 || this.#used) {
        // Grow geometrically for fragmented frames. Never retain a large response after dispatch.
        if (this.#partial.length < size) {
          const capacity = Math.max(size, 4096, this.#partial.length * 2);
          const buffer = Buffer.allocUnsafe(Math.min(CORE_FRAME_BYTES_MAX, capacity));
          this.#partial.copy(buffer, 0, 0, this.#used);
          this.#partial = buffer;
        }
        part.copy(this.#partial, this.#used);
        this.#used = size;
        if (end === -1) return;
      }
      let text: string;
      try {
        text = this.#decoder.decode(this.#used ? this.#partial.subarray(0, size) : part);
      } catch {
        this.close({ code: "frame-malformed", message: "Invalid core frame encoding" });
        return;
      }
      this.#used = 0;
      if (this.#partial.length > 65536) this.#partial = Buffer.alloc(0);
      this.#receive?.(text);
      start = end + 1;
    }
  }

  send(frame: string): void {
    if (this.#closed) throw new CoreProtocolError("channel-closed", "Core pipe closed");
    if (typeof frame !== "string" || !frame.length || /[\r\n\u2028\u2029]/u.test(frame)) {
      throw new CoreProtocolError("frame-malformed", "Expected a single core frame");
    }
    const size = Buffer.byteLength(frame);
    if (size > CORE_FRAME_BYTES_MAX) throw new CoreProtocolError("payload-too-large", "Core frame exceeds cap");
    if (this.output.writableLength + size > CORE_FRAME_BYTES_MAX) {
      this.close(lost);
      throw new CoreProtocolError("peer-lost", "Core output queue full");
    }
    this.output.write(`${frame}\n`, "utf8");
  }

  // Only after prepareUpload has bound a transaction to this pipe. One write
  // keeps concurrent control frames outside the payload, even under backpressure.
  async sendUploadPart(transaction: string, index: number, part: string, signal: AbortSignal, scratch?: Buffer): Promise<Buffer> {
    signal.throwIfAborted();
    if (this.#closed) throw new CoreProtocolError("channel-closed", "Core pipe closed");
    if (!/^[0-9a-f]{32}$/u.test(transaction) || !Number.isSafeInteger(index) || index < 0 || index > 0xffffffff ||
        !part.length || part.length > 1024 * 1024) {
      throw new CoreProtocolError("frame-malformed", "Invalid upload part");
    }
    const length = Buffer.byteLength(part);
    if (length > 1024 * 1024 || this.output.writableLength + 41 + length > CORE_FRAME_BYTES_MAX) {
      throw new CoreProtocolError("payload-too-large", "Upload part exceeds cap");
    }
    // Only reuse this transaction's drained frame. Never send a prior part's tail.
    const bytes = 41 + length;
    if (!scratch || scratch.length < bytes) scratch = Buffer.allocUnsafe(bytes);
    const frame = scratch.length === bytes ? scratch : scratch.subarray(0, bytes);
    frame[0] = 0;
    frame.write(transaction, 1, 32, "ascii");
    frame.writeUInt32LE(index, 33);
    frame.writeUInt32LE(length, 37);
    if (frame.write(part, 41, length, "utf8") !== length) throw new CoreProtocolError("frame-malformed", "Short upload part");
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      try {
        this.output.write(frame, error => {
          signal.removeEventListener("abort", abort);
          if (error) reject(error);
          else resolve();
        });
      } catch (error) {
        signal.removeEventListener("abort", abort);
        reject(error);
      }
    });
    return scratch;
  }

  close(reason: CoreCloseReason): void {
    if (this.#closed) return;
    this.#closed = reason;
    this.#partial = Buffer.alloc(0);
    this.input.destroy();
    this.output.destroy();
    this.#notify?.(reason);
  }
}
