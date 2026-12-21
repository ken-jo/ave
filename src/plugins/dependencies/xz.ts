/**
 * A bounded `.xz` decoder (LZMA2 filter only) for runtime-dependency archives. It runs only on bytes whose SHA-256 already matched the
 * reviewed pin, and stops as soon as the output would pass `maxOutputBytes`. Follows the XZ file format 1.2.1 and the LZMA2 chunk
 * layout of XZ Embedded; block checks (CRC32, CRC64, SHA-256) and the index are verified, so a decoder fault cannot pass silently.
 */
import { createHash } from "node:crypto";
import { bindAveHomeFiles } from "../../shared/ave-home-authority.js";
import { type FileRange, withFileRange } from "./file-range.js";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { PluginDependencyError } from "./errors.js";

const STREAM_MAGIC = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00];
const FOOTER_MAGIC = [0x59, 0x5a];
const LZMA2_FILTER_ID = 0x21;
// Pure-JS LZMA decodes a few MB/s on binary data; yield between chunks so a large archive never holds the main process.
const YIELD_AFTER_MS = 25;
const CHECK_SIZES = [0, 4, 4, 4, 8, 8, 8, 16, 16, 16, 32, 32, 32, 64, 64, 64];

function invalid(message: string): PluginDependencyError {
  return new PluginDependencyError("dependency-archive-invalid", `xz: ${message}`);
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: FileRange, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i += 1) crc = CRC32_TABLE[(crc ^ bytes.byte(i)) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// CRC64 (ECMA-182, reflected) split into 32-bit halves so it runs without BigInt.
const CRC64_TABLE = (() => {
  const lo = new Uint32Array(256);
  const hi = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let l = i;
    let h = 0;
    for (let k = 0; k < 8; k += 1) {
      const bit = l & 1;
      l = ((l >>> 1) | ((h & 1) << 31)) >>> 0;
      h >>>= 1;
      if (bit) {
        l = (l ^ 0xd7870f42) >>> 0;
        h = (h ^ 0xc96c5795) >>> 0;
      }
    }
    lo[i] = l;
    hi[i] = h;
  }
  return { lo, hi };
})();

function crc64(bytes: FileRange, start: number, end: number): Buffer {
  let lo = 0xffffffff;
  let hi = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    const index = (lo ^ bytes.byte(i)) & 0xff;
    lo = (((lo >>> 8) | (hi << 24)) ^ CRC64_TABLE.lo[index]) >>> 0;
    hi = ((hi >>> 8) ^ CRC64_TABLE.hi[index]) >>> 0;
  }
  const out = Buffer.alloc(8);
  out.writeUInt32LE((lo ^ 0xffffffff) >>> 0, 0);
  out.writeUInt32LE((hi ^ 0xffffffff) >>> 0, 4);
  return out;
}

class Reader {
  constructor(readonly bytes: FileRange, public pos: number) {}

  byte(): number {
    if (this.pos >= this.bytes.length) throw invalid("input ends early");
    return this.bytes.byte(this.pos++);
  }

  /** Multibyte integer: 7 bits per byte, at most 9 bytes, no redundant trailing zero byte. */
  vli(): number {
    let value = 0;
    let multiplier = 1;
    for (let i = 0; i < 9; i += 1) {
      const b = this.byte();
      value += (b & 0x7f) * multiplier;
      if (!Number.isSafeInteger(value)) throw invalid("integer too large");
      if ((b & 0x80) === 0) {
        if (i > 0 && b === 0) throw invalid("non-minimal integer");
        return value;
      }
      multiplier *= 128;
    }
    throw invalid("integer longer than 9 bytes");
  }

  u32le(): number {
    const b0 = this.byte();
    const b1 = this.byte();
    const b2 = this.byte();
    const b3 = this.byte();
    return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
  }
}

/** Keep a hot window of dictionary history. Older matches read the already written TAR.
 * A chunk has at most 21 bits of output length, regardless of the dictionary property. */
class Output {
  readonly buf = new Uint8Array(8 << 20);
  pos = 0;
  base = 0;
  private written = 0;

  constructor(
    readonly history: FileRange,
    private readonly write: (chunk: Uint8Array) => Promise<void>,
    private readonly requireSpace: (bytes: number) => Promise<unknown>,
  ) {}

  async reserve(extra: number): Promise<void> {
    if (this.pos + extra > this.history.length) {
      throw new PluginDependencyError("dependency-archive-limit", `xz: decoded output passes ${this.history.length} bytes`);
    }
    await this.requireSpace(extra);
    if (this.pos + extra - this.base > this.buf.length) {
      const keep = this.buf.length / 2;
      this.buf.copyWithin(0, this.pos - this.base - keep, this.pos - this.base);
      this.base = this.pos - keep;
    }
  }

  byte(at: number): number {
    return at < this.base ? this.history.byte(at) : this.buf[at - this.base];
  }

  async flush(): Promise<void> {
    await this.write(this.buf.subarray(this.written - this.base, this.pos - this.base));
    this.written = this.pos;
  }
}

const PROB_INIT = 1024;
const STATES = 12;
const POS_STATES_MAX = 16;
const END_POS_MODEL_INDEX = 14;
const FULL_DISTANCES = 128;
const ALIGN_BITS = 4;
const LEN_LOW = 8;
const LEN_MID = 8;
const LEN_HIGH = 256;

class LengthDecoder {
  choice = new Uint16Array(2);
  low = new Uint16Array(POS_STATES_MAX * LEN_LOW);
  mid = new Uint16Array(POS_STATES_MAX * LEN_MID);
  high = new Uint16Array(LEN_HIGH);

  reset(): void {
    this.choice.fill(PROB_INIT);
    this.low.fill(PROB_INIT);
    this.mid.fill(PROB_INIT);
    this.high.fill(PROB_INIT);
  }
}

/** One LZMA2 stream: range coder, probabilities and state persist across chunks until a chunk resets them. */
class Lzma2Decoder {
  // Range coder state in a typed array: [range, code] stay unboxed uint32 in the hot loop.
  private readonly rc = new Uint32Array(2);
  private input: Uint8Array = new Uint8Array(0);
  private inPos = 0;
  private inEnd = 0;

  private lc = 0;
  private lp = 0;
  private pb = 0;
  private state = 0;
  private rep0 = 0;
  private rep1 = 0;
  private rep2 = 0;
  private rep3 = 0;
  private dictStart = 0;
  private needDictReset = true;
  private needProps = true;

  private readonly isMatch = new Uint16Array(STATES * POS_STATES_MAX);
  private readonly isRep = new Uint16Array(STATES);
  private readonly isRepG0 = new Uint16Array(STATES);
  private readonly isRepG1 = new Uint16Array(STATES);
  private readonly isRepG2 = new Uint16Array(STATES);
  private readonly isRep0Long = new Uint16Array(STATES * POS_STATES_MAX);
  private readonly distSlot = new Uint16Array(4 * 64);
  private readonly distSpecial = new Uint16Array(FULL_DISTANCES - END_POS_MODEL_INDEX);
  private readonly distAlign = new Uint16Array(1 << ALIGN_BITS);
  private readonly matchLen = new LengthDecoder();
  private readonly repLen = new LengthDecoder();
  private literal = new Uint16Array(0x300);

  constructor(private readonly dictSize: number, private readonly out: Output) {}

  /** Decodes chunks from `reader` until the end-of-stream control byte, yielding to the event loop between chunks. */
  async decode(reader: Reader): Promise<void> {
    let slice = Date.now();
    for (;;) {
      if (Date.now() - slice > YIELD_AFTER_MS) {
        await yieldToEventLoop();
        slice = Date.now();
      }
      const control = reader.byte();
      if (control === 0x00) return;
      if (control === 0x01 || control === 0x02) {
        if (control === 0x01) this.resetDictionary();
        else if (this.needDictReset) throw invalid("first LZMA2 chunk does not reset the dictionary");
        const size = ((reader.byte() << 8) | reader.byte()) + 1;
        if (reader.pos + size > reader.bytes.length) throw invalid("uncompressed chunk ends early");
        await this.out.reserve(size);
        this.out.buf.set(reader.bytes.read(reader.pos, size), this.out.pos - this.out.base);
        this.out.pos += size;
        await this.out.flush();
        reader.pos += size;
        continue;
      }
      if (control < 0x80) throw invalid(`unknown LZMA2 control byte ${control}`);
      const uncompressed = ((control & 0x1f) << 16) + ((reader.byte() << 8) | reader.byte()) + 1;
      const compressed = ((reader.byte() << 8) | reader.byte()) + 1;
      const reset = (control >>> 5) & 0x03;
      if (reset === 3) this.resetDictionary();
      else if (this.needDictReset) throw invalid("first LZMA2 chunk does not reset the dictionary");
      if (reset >= 2) {
        this.setProperties(reader.byte());
        this.needProps = false;
      } else if (this.needProps) {
        throw invalid("LZMA2 chunk needs properties first");
      }
      if (reset >= 1) this.resetState();
      if (reader.pos + compressed > reader.bytes.length) throw invalid("LZMA chunk ends early");
      await this.out.reserve(uncompressed);
      this.decodeChunk(reader.bytes.read(reader.pos, compressed), 0, compressed, uncompressed);
      await this.out.flush();
      reader.pos += compressed;
    }
  }

  private resetDictionary(): void {
    this.dictStart = this.out.pos;
    this.needDictReset = false;
    // A dictionary reset also needs new properties and a state reset (XZ Embedded's need_props).
    this.needProps = true;
  }

  private setProperties(props: number): void {
    if (props > (4 * 5 + 4) * 9 + 8) throw invalid("LZMA properties out of range");
    this.pb = Math.floor(props / 45);
    const rest = props % 45;
    this.lp = Math.floor(rest / 9);
    this.lc = rest % 9;
    if (this.lc + this.lp > 4) throw invalid("LZMA2 lc + lp passes 4");
    const size = 0x300 << (this.lc + this.lp);
    if (this.literal.length !== size) this.literal = new Uint16Array(size);
  }

  private resetState(): void {
    this.state = 0;
    this.rep0 = this.rep1 = this.rep2 = this.rep3 = 0;
    this.isMatch.fill(PROB_INIT);
    this.isRep.fill(PROB_INIT);
    this.isRepG0.fill(PROB_INIT);
    this.isRepG1.fill(PROB_INIT);
    this.isRepG2.fill(PROB_INIT);
    this.isRep0Long.fill(PROB_INIT);
    this.distSlot.fill(PROB_INIT);
    this.distSpecial.fill(PROB_INIT);
    this.distAlign.fill(PROB_INIT);
    this.matchLen.reset();
    this.repLen.reset();
    this.literal.fill(PROB_INIT);
  }

  // ── range decoder ──────────────────────────────────────────────────
  private nextInput(): number {
    if (this.inPos >= this.inEnd) throw invalid("LZMA chunk reads past its compressed size");
    return this.input[this.inPos++];
  }

  private normalize(): void {
    const rc = this.rc;
    if (rc[0] < 0x01000000) {
      rc[0] = rc[0] << 8;
      rc[1] = (rc[1] << 8) | this.nextInput();
    }
  }

  private bit(probs: Uint16Array, index: number): number {
    const rc = this.rc;
    if (rc[0] < 0x01000000) {
      rc[0] = rc[0] << 8;
      rc[1] = (rc[1] << 8) | this.nextInput();
    }
    const prob = probs[index];
    const bound = (rc[0] >>> 11) * prob;
    if (rc[1] < bound) {
      rc[0] = bound;
      probs[index] = prob + ((2048 - prob) >>> 5);
      return 0;
    }
    rc[0] -= bound;
    rc[1] -= bound;
    probs[index] = prob - (prob >>> 5);
    return 1;
  }

  private bitTree(probs: Uint16Array, offset: number, bits: number): number {
    let symbol = 1;
    for (let i = 0; i < bits; i += 1) symbol = (symbol << 1) | this.bit(probs, offset + symbol);
    return symbol - (1 << bits);
  }

  private reverseBitTree(probs: Uint16Array, offset: number, bits: number): number {
    let symbol = 1;
    let result = 0;
    for (let i = 0; i < bits; i += 1) {
      const b = this.bit(probs, offset + symbol);
      symbol = (symbol << 1) | b;
      result |= b << i;
    }
    return result;
  }

  private direct(bits: number): number {
    const rc = this.rc;
    let result = 0;
    for (let i = 0; i < bits; i += 1) {
      if (rc[0] < 0x01000000) {
        rc[0] = rc[0] << 8;
        rc[1] = (rc[1] << 8) | this.nextInput();
      }
      rc[0] = rc[0] >>> 1;
      let b = 0;
      if (rc[1] >= rc[0]) {
        rc[1] -= rc[0];
        b = 1;
      }
      result = ((result << 1) | b) >>> 0;
    }
    return result;
  }

  private length(decoder: LengthDecoder, posState: number): number {
    if (this.bit(decoder.choice, 0) === 0) return 2 + this.bitTree(decoder.low, posState * LEN_LOW, 3);
    if (this.bit(decoder.choice, 1) === 0) return 2 + LEN_LOW + this.bitTree(decoder.mid, posState * LEN_MID, 3);
    return 2 + LEN_LOW + LEN_MID + this.bitTree(decoder.high, 0, 8);
  }

  private distance(len: number): number {
    const lenState = Math.min(len - 2, 3);
    const slot = this.bitTree(this.distSlot, lenState * 64, 6);
    if (slot < 4) return slot;
    const directBits = (slot >>> 1) - 1;
    let dist = ((2 | (slot & 1)) << directBits) >>> 0;
    if (slot < END_POS_MODEL_INDEX) {
      // The special-distance tree for this slot starts at dist - slot inside distSpecial (offset by one for the 1-based tree).
      return (dist + this.reverseBitTree(this.distSpecial, dist - slot - 1, directBits)) >>> 0;
    }
    dist = (dist + ((this.direct(directBits - ALIGN_BITS) << ALIGN_BITS) >>> 0)) >>> 0;
    return (dist + this.reverseBitTree(this.distAlign, -1, ALIGN_BITS)) >>> 0;
  }

  private decodeChunk(bytes: Uint8Array, start: number, compressed: number, uncompressed: number): void {
    this.input = bytes;
    this.inPos = start;
    this.inEnd = start + compressed;
    if (compressed < 5 || this.nextInput() !== 0) throw invalid("range coder does not start with a zero byte");
    let code = 0;
    for (let i = 0; i < 4; i += 1) code = ((code << 8) | this.nextInput()) >>> 0;
    this.rc[1] = code;
    this.rc[0] = 0xffffffff;

    const out = this.out;
    const buf = out.buf;
    const end = out.pos + uncompressed;
    const pbMask = (1 << this.pb) - 1;
    const lpMask = (1 << this.lp) - 1;
    while (out.pos < end) {
      const pos = out.pos;
      // Positions count from the last dictionary reset, as the LZMA2 reference decoders do.
      const posState = (pos - this.dictStart) & pbMask;
      const state = this.state;
      if (this.bit(this.isMatch, state * POS_STATES_MAX + posState) === 0) {
        const prev = pos > this.dictStart ? out.byte(pos - 1) : 0;
        const offset = 0x300 * ((((pos - this.dictStart) & lpMask) << this.lc) + (prev >>> (8 - this.lc)));
        let symbol = 1;
        if (state >= 7) {
          let matchByte = out.byte(pos - this.rep0 - 1);
          do {
            const matchBit = (matchByte >>> 7) & 1;
            matchByte <<= 1;
            const b = this.bit(this.literal, offset + ((1 + matchBit) << 8) + symbol);
            symbol = (symbol << 1) | b;
            if (matchBit !== b) break;
          } while (symbol < 0x100);
        }
        while (symbol < 0x100) symbol = (symbol << 1) | this.bit(this.literal, offset + symbol);
        buf[pos - out.base] = symbol & 0xff;
        out.pos = pos + 1;
        this.state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
        continue;
      }
      let len: number;
      if (this.bit(this.isRep, state) === 0) {
        this.rep3 = this.rep2;
        this.rep2 = this.rep1;
        this.rep1 = this.rep0;
        len = this.length(this.matchLen, posState);
        this.state = state < 7 ? 7 : 10;
        this.rep0 = this.distance(len);
        if (this.rep0 === 0xffffffff) throw invalid("end marker inside an LZMA2 chunk");
      } else {
        if (pos === this.dictStart) throw invalid("repeated match before any data");
        if (this.bit(this.isRepG0, state) === 0) {
          if (this.bit(this.isRep0Long, state * POS_STATES_MAX + posState) === 0) {
            this.state = state < 7 ? 9 : 11;
            buf[pos - out.base] = out.byte(pos - this.rep0 - 1);
            out.pos = pos + 1;
            continue;
          }
        } else {
          let dist: number;
          if (this.bit(this.isRepG1, state) === 0) {
            dist = this.rep1;
          } else {
            if (this.bit(this.isRepG2, state) === 0) {
              dist = this.rep2;
            } else {
              dist = this.rep3;
              this.rep3 = this.rep2;
            }
            this.rep2 = this.rep1;
          }
          this.rep1 = this.rep0;
          this.rep0 = dist;
        }
        len = this.length(this.repLen, posState);
        this.state = state < 7 ? 8 : 11;
      }
      const distance = this.rep0 + 1;
      if (distance > pos - this.dictStart || distance > this.dictSize) throw invalid("match distance passes the dictionary");
      if (len > end - pos) throw invalid("match runs past the chunk");
      let from = pos - distance;
      let to = pos;
      for (let i = 0; i < len; i += 1) buf[to++ - out.base] = out.byte(from++);
      out.pos = to;
    }
    this.normalize();
    if (this.inPos !== this.inEnd || this.rc[1] !== 0) throw invalid("LZMA chunk does not end where its size says");
  }
}

function lzma2DictSize(props: number): number {
  if (props > 40) throw invalid("LZMA2 dictionary size out of range");
  if (props === 40) return 0xffffffff;
  return (2 | (props & 1)) * 2 ** (Math.floor(props / 2) + 11);
}

function equalBytes(bytes: FileRange, at: number, expected: readonly number[]): boolean {
  return at + expected.length <= bytes.length && expected.every((value, index) => bytes.byte(at + index) === value);
}

function verifyCheck(type: number, data: FileRange, start: number, end: number, stored: Uint8Array): void {
  let computed: Uint8Array;
  if (type === 0x01) {
    computed = Buffer.alloc(4);
    (computed as Buffer).writeUInt32LE(crc32(data, start, end), 0);
  } else if (type === 0x04) {
    computed = crc64(data, start, end);
  } else if (type === 0x0a) {
    const hash = createHash("sha256");
    for (let at = start; at < end; at += 65536) hash.update(data.read(at, Math.min(65536, end - at)));
    computed = hash.digest();
  } else {
    throw invalid(`unsupported block check type ${type}`);
  }
  if (!Buffer.from(computed).equals(Buffer.from(stored))) throw invalid("block check does not match its data");
}

// Compare the ordered index without retaining one record per block.
function indexDigest() {
  const hash = createHash("sha256");
  return {
    add: (unpadded: number, uncompressed: number) => hash.update(`${unpadded}:${uncompressed}\n`),
    digest: () => hash.digest(),
  };
}

async function decodeStream(reader: Reader, out: Output): Promise<void> {
  const bytes = reader.bytes;
  const headerStart = reader.pos;
  if (!equalBytes(bytes, headerStart, STREAM_MAGIC)) throw invalid("missing stream header magic");
  reader.pos += 6;
  const flags0 = reader.byte();
  const checkType = reader.byte();
  if (flags0 !== 0 || checkType > 0x0f) throw invalid("unsupported stream flags");
  if (reader.u32le() !== crc32(bytes, headerStart + 6, headerStart + 8)) throw invalid("stream header CRC32 mismatch");

  const records = indexDigest();
  let blocks = 0;
  for (;;) {
    const blockStart = reader.pos;
    const sizeByte = reader.byte();
    if (sizeByte === 0x00) break;
    const headerSize = (sizeByte + 1) * 4;
    if (blockStart + headerSize > bytes.length) throw invalid("block header ends early");
    const headerEnd = blockStart + headerSize - 4;
    const header = new Reader(bytes.slice(0, headerEnd), blockStart + 1);
    const blockFlags = header.byte();
    if (blockFlags & 0x3c) throw invalid("reserved block flags set");
    if ((blockFlags & 0x03) !== 0) throw invalid("only a single LZMA2 filter is supported");
    const declaredCompressed = blockFlags & 0x40 ? header.vli() : null;
    const declaredUncompressed = blockFlags & 0x80 ? header.vli() : null;
    if (header.vli() !== LZMA2_FILTER_ID) throw invalid("only the LZMA2 filter is supported");
    if (header.vli() !== 1) throw invalid("LZMA2 filter properties must be one byte");
    const dictSize = lzma2DictSize(header.byte());
    for (let i = header.pos; i < headerEnd; i += 1) if (bytes.byte(i) !== 0) throw invalid("block header padding is not zero");
    const headerCrc = new Reader(bytes, headerEnd).u32le();
    if (headerCrc !== crc32(bytes, blockStart, headerEnd)) throw invalid("block header CRC32 mismatch");

    const dataStart = blockStart + headerSize;
    const outStart = out.pos;
    const body = new Reader(bytes, dataStart);
    await new Lzma2Decoder(dictSize, out).decode(body);
    const compressed = body.pos - dataStart;
    const uncompressed = out.pos - outStart;
    if (declaredCompressed !== null && declaredCompressed !== compressed) throw invalid("block compressed size mismatch");
    if (declaredUncompressed !== null && declaredUncompressed !== uncompressed) throw invalid("block uncompressed size mismatch");
    while ((body.pos - blockStart) % 4 !== 0) if (body.byte() !== 0) throw invalid("block padding is not zero");
    const checkSize = CHECK_SIZES[checkType];
    if (body.pos + checkSize > bytes.length) throw invalid("block check ends early");
    if (checkType !== 0) verifyCheck(checkType, out.history, outStart, out.pos, bytes.read(body.pos, checkSize));
    reader.pos = body.pos + checkSize;
    records.add(headerSize + compressed + checkSize, uncompressed);
    blocks += 1;
  }

  // Index: the indicator byte was consumed by the loop above.
  const indexStart = reader.pos - 1;
  const count = reader.vli();
  if (count !== blocks) throw invalid("index record count mismatch");
  const index = indexDigest();
  for (let i = 0; i < count; i += 1) index.add(reader.vli(), reader.vli());
  if (!index.digest().equals(records.digest())) throw invalid("index record mismatch");
  while ((reader.pos - indexStart) % 4 !== 0) if (reader.byte() !== 0) throw invalid("index padding is not zero");
  const indexEnd = reader.pos;
  if (reader.u32le() !== crc32(bytes, indexStart, indexEnd)) throw invalid("index CRC32 mismatch");
  const indexSize = reader.pos - indexStart;

  const footerStart = reader.pos;
  const footerCrc = reader.u32le();
  const backwardSize = (reader.u32le() + 1) * 4;
  const footerFlags0 = reader.byte();
  const footerCheck = reader.byte();
  if (footerCrc !== crc32(bytes, footerStart + 4, footerStart + 10)) throw invalid("stream footer CRC32 mismatch");
  if (backwardSize !== indexSize) throw invalid("stream footer backward size mismatch");
  if (footerFlags0 !== flags0 || footerCheck !== checkType) throw invalid("stream footer flags differ from the header");
  if (!equalBytes(bytes, reader.pos, FOOTER_MAGIC)) throw invalid("missing stream footer magic");
  reader.pos += 2;
}

async function decodeXz(input: FileRange, out: Output): Promise<void> {
  const reader = new Reader(input, 0);
  let streams = 0;
  while (reader.pos < input.length) {
    // Stream padding: zero bytes in multiples of four between and after streams.
    if (streams > 0 && input.byte(reader.pos) === 0) {
      const padStart = reader.pos;
      while (reader.pos < input.length && input.byte(reader.pos) === 0) reader.pos += 1;
      if ((reader.pos - padStart) % 4 !== 0) throw invalid("stream padding is not a multiple of four bytes");
      continue;
    }
    await decodeStream(reader, out);
    streams += 1;
  }
  if (streams === 0) throw invalid("no stream");
}

/** The read-only history window spans the output limit. Each flush goes through the bound writer. */
export async function withDecodedXz<T>(
  verifiedPath: string, size: number, tarCap: number, requireSpace: (bytes: number) => Promise<unknown>,
  consume: (path: string) => Promise<T>,
): Promise<T> {
  const path = `${verifiedPath}.tar`;
  const files = bindAveHomeFiles(path);
  const tar = await files.createExclusive(path, 0o600);
  try {
    try {
      await withFileRange(verifiedPath, size, (input) =>
        withFileRange(path, tarCap, (history) => decodeXz(input, new Output(history, tar.write, requireSpace))));
    } finally {
      await tar.close();
    }
    return await consume(path);
  } finally {
    await files.remove(path, { force: true });
  }
}
