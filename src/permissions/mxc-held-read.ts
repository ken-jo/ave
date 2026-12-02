import { EventEmitter, once } from "node:events";
import type { Readable } from "node:stream";
import { toUSVString } from "node:util";
import { MxcImagePathUnverifiedError } from "./mxc-extension-errors.js";
import type { MxcHeldReadOperand } from "./mxc-held-read-evidence.js";

const MAX_REQUEST = 1024 * 1024;
const MAX_REPLY = 8 * 1024 * 1024;
const MAX_PATHS = 64;

const refuse = (): never => { throw new MxcImagePathUnverifiedError(); };

export function encodeMxcHeldReadRequest(operands: readonly MxcHeldReadOperand[], nonce: Buffer): Buffer {
  if (operands.length < 3 || operands.length > MAX_PATHS) return refuse();
  const header = Buffer.alloc(28);
  header.write("AVR1");
  nonce.copy(header, 8);
  header.writeUInt32LE(operands.length, 24);
  let size = 20;
  const records = [header];
  for (const { path, content } of operands) {
    if (!/^[a-z]:\\/iu.test(path) || path.length >= 32768 || path.includes("\0") || toUSVString(path) !== path) return refuse();
    const data = Buffer.from(path);
    size += data.length + 5;
    if (size > MAX_REQUEST) return refuse();
    const prefix = Buffer.alloc(5);
    prefix[0] = Number(content);
    prefix.writeUInt32LE(data.length, 1);
    records.push(prefix, data);
  }
  header.writeUInt32LE(size, 4);
  return Buffer.concat(records, size + 8);
}

interface ReplyBuffer {
  readonly changed: EventEmitter;
  readonly chunks: Buffer[];
  available: number;
  ended: boolean;
  invalid: boolean;
}

const replyBuffers = new WeakMap<Readable, ReplyBuffer>();

function bufferReplies(stream: Readable): ReplyBuffer {
  const state = { changed: new EventEmitter(), chunks: [] as Buffer[], available: 0, ended: stream.readableEnded || stream.destroyed, invalid: false };
  const end = () => {
    state.ended = true;
    state.changed.emit("change");
  };
  stream.on("end", end);
  stream.on("close", end);
  stream.on("error", end);
  stream.on("data", (chunk: Buffer) => {
    if (state.invalid) return;
    state.available += chunk.length;
    if (state.available > MAX_REPLY) {
      state.invalid = true;
      state.chunks.length = 0;
    } else {
      state.chunks.push(chunk);
    }
    state.changed.emit("change");
  });
  replyBuffers.set(stream, state);
  return state;
}

export async function readMxcNativeBytes(stream: Readable, size: number, signal: AbortSignal): Promise<Buffer> {
  if (!Number.isInteger(size) || size < 1 || size > MAX_REPLY) return refuse();
  const state = replyBuffers.get(stream) ?? bufferReplies(stream);
  while (!state.invalid && state.available < size && !state.ended) {
    await once(state.changed, "change", { signal });
  }
  signal.throwIfAborted();
  if (state.invalid || state.available < size) return refuse();
  const result = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const chunk = state.chunks[0];
    const count = chunk.copy(result, offset, 0, size - offset);
    if (count === chunk.length) state.chunks.shift();
    else state.chunks[0] = chunk.subarray(count);
    offset += count;
  }
  state.available -= size;
  return result;
}
