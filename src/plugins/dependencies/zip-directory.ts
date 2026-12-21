import type { FileRange } from "./file-range.js";
import { PluginDependencyError } from "./errors.js";

const END_RECORD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_END = 0x06064b50;
const CENTRAL_HEADER = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const ZIP64_FIELD = 0x0001;
const EXTENDED = 0xffffffff;

function invalid(): never {
  throw new PluginDependencyError("dependency-archive-invalid", "invalid zip directory or local header");
}

function wide(bytes: Buffer, at: number): number {
  const value = Number(bytes.readBigUInt64LE(at));
  return Number.isSafeInteger(value) ? value : invalid();
}

function directory(file: FileRange) {
  // The end record is followed by at most a 16-bit comment.
  const start = Math.max(0, file.length - 22 - 0xffff);
  const tail = file.read(start, file.length - start);
  for (let at = file.length - 22; at >= start; at -= 1) {
    if (tail.readUInt32LE(at - start) !== END_RECORD) continue;
    const end = file.read(at, 22);
    if (at + 22 + end.readUInt16LE(20) !== file.length) continue;
    if (end.readUInt32LE(4) !== 0) return invalid();
    const count = end.readUInt16LE(10);
    const offset = end.readUInt32LE(16);
    const size = end.readUInt32LE(12);
    if (count !== 0xffff && offset !== EXTENDED && size !== EXTENDED) return { count, offset, size };
    const locator = file.read(at - 20, 20);
    if (locator.readUInt32LE() !== ZIP64_LOCATOR || locator.readUInt32LE(4) !== 0 || locator.readUInt32LE(16) !== 1) return invalid();
    const extended = file.read(wide(locator, 8), 56);
    if (extended.readUInt32LE() !== ZIP64_END || extended.readBigUInt64LE(16) !== 0n) return invalid();
    return { count: wide(extended, 32), offset: wide(extended, 48), size: wide(extended, 40) };
  }
  return invalid();
}

function sizes(fields: number[], extra: Buffer): number[] {
  if (!fields.includes(EXTENDED)) return fields;
  for (let at = 0; at + 4 <= extra.length;) {
    const tag = extra.readUInt16LE(at);
    const length = extra.readUInt16LE(at + 2);
    at += 4;
    if (at + length > extra.length) return invalid();
    if (tag === ZIP64_FIELD) {
      const values = extra.subarray(at, at + length);
      let index = 0;
      return fields.map((value) => value === EXTENDED ? wide(values, index++ * 8) : value);
    }
    at += length;
  }
  return invalid();
}

/** Read a single-disk directory one record at a time. Payloads stay in the verified file. */
export function* zipEntries(file: FileRange, maxEntries: number) {
  const { count, offset, size } = directory(file);
  if (count > maxEntries) throw new PluginDependencyError("dependency-archive-limit", "zip entry count exceeded");
  if (offset + size > file.length) invalid();
  let at = offset;
  for (let i = 0; i < count; i += 1) {
    const header = file.read(at, 46);
    if (header.readUInt32LE() !== CENTRAL_HEADER || header.readUInt16LE(34) !== 0) invalid();
    const flags = header.readUInt16LE(8);
    const method = header.readUInt16LE(10);
    const crc = header.readUInt32LE(16);
    const fields = [header.readUInt32LE(24), header.readUInt32LE(20), header.readUInt32LE(42)];
    const nameLength = header.readUInt16LE(28);
    const extraLength = header.readUInt16LE(30);
    const commentLength = header.readUInt16LE(32);
    const attr = header.readUInt32LE(38);
    at += 46;
    const name = Buffer.from(file.read(at, nameLength));
    const [declared, compressed, local] = sizes(fields, file.read(at + nameLength, extraLength));
    at += nameLength + extraLength + commentLength;
    if (at > offset + size || flags & 1 || (method !== 0 && method !== 8)) invalid();
    const body = file.read(local, 30);
    if (body.readUInt32LE() !== LOCAL_HEADER || body.readUInt16LE(8) !== method || body.readUInt16LE(6) & 1) invalid();
    if (!((flags | body.readUInt16LE(6)) & 8) && body.readUInt32LE(14) !== crc) invalid();
    if (body.readUInt16LE(26) !== nameLength) invalid();
    const start = local + 30 + nameLength + body.readUInt16LE(28);
    if (start + compressed > offset || !name.equals(file.read(local + 30, nameLength))) invalid();
    const entryName = name.toString("utf8");
    yield { entryName, attr, declared, compressed, method, crc, start };
  }
}
