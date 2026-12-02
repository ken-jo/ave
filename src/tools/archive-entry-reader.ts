import { Readable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { createGunzip, type Gunzip } from "node:zlib";
import { EntryData, Header, Pax } from "tar/core/raw";
import { caseFoldForMatch } from "../permissions/sensitive-paths.js";
import { FileTransferError } from "./file-transfer-error.js";
import { validateFileTransferLimits } from "./file-transfer-policy.js";
import type {
  ArchiveFormat,
  FileTransferLimits,
  TransferTreeSink,
} from "./file-transfer-types.js";

const TAR_BLOCK_BYTES = 512;
const META_TYPES = new Set([
  "ExtendedHeader", "OldExtendedHeader", "GlobalExtendedHeader",
  "NextFileHasLongPath", "OldGnuLongPath",
]);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function invalid(message: string, cause?: unknown): FileTransferError {
  return new FileTransferError("invalid-archive", message, { cause });
}

function reserve(current: number, bytes: number, limit: number, label: string): number {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw invalid(`Invalid ${label}`);
  if (bytes > limit - current) {
    throw new FileTransferError("limit-exceeded", `Archive ${label} limit exceeded`);
  }
  return current + bytes;
}

function isZero(bytes: Uint8Array): boolean {
  return bytes.every((value) => value === 0);
}

function decodeMetadata(bytes: Buffer): string {
  try {
    return utf8Decoder.decode(bytes);
  } catch (error) {
    throw invalid("Archive metadata is not valid UTF-8", error);
  }
}

function validateHeaderStrings(block: Buffer): void {
  const fields = [block.subarray(0, 100)];
  if (block.subarray(257, 265).toString("ascii") === "ustar\0" + "00") {
    fields.push(block.subarray(345, block[475] ? 500 : 475));
  }
  for (const field of fields) {
    const nul = field.indexOf(0);
    if (nul >= 0 && !isZero(field.subarray(nul))) throw invalid("Archive header path contains an embedded NUL");
    decodeMetadata(nul < 0 ? field : field.subarray(0, nul));
  }
}

function hasZeroSizeField(block: Buffer): boolean {
  const field = block.subarray(124, 136);
  return field[0] === 0x80 ? isZero(field.subarray(1)) : field.every((byte) => byte === 0 || byte === 0x20 || byte === 0x30);
}

function readPax(bytes: Buffer, previous: Pax | undefined, global: boolean): Pax {
  // Validate PAX byte-length boundaries before the decoder discards unknown fields.
  decodeMetadata(bytes);
  let size = previous?.size;
  let nlink = previous?.nlink;
  let offset = 0;
  while (offset < bytes.length) {
    const space = bytes.indexOf(0x20, offset);
    if (space < offset + 1 || space - offset > 16) throw invalid("Invalid extended metadata length");
    const digits = bytes.subarray(offset, space).toString("ascii");
    if (!/^[1-9][0-9]*$/.test(digits)) throw invalid("Invalid extended metadata length");
    const length = Number(digits);
    const end = offset + length;
    if (!Number.isSafeInteger(length) || length < space - offset + 4 || end > bytes.length || bytes[end - 1] !== 0x0a) {
      throw invalid("Invalid extended metadata record boundary");
    }
    const equals = bytes.indexOf(0x3d, space + 1);
    if (equals <= space + 1 || equals >= end - 1) throw invalid("Invalid extended metadata key");
    const key = bytes.subarray(space + 1, equals).toString("utf8");
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) throw invalid("Invalid extended metadata key");
    const value = bytes.subarray(equals + 1, end - 1);
    // Keep control characters out of extended metadata values.
    if (value.includes(0x0a) || value.includes(0)) throw invalid("Unsupported extended metadata value");
    if (/^GNU\.sparse(?:\.|$)/.test(key) || /^SCHILY\.(?:realsize|holes|sparse(?:\..*)?)$/.test(key) || key === "SUN.holesdata" || (key === "SCHILY.filetype" && value.toString("utf8") === "sparse")) {
      throw new FileTransferError("unsupported-entry", "Sparse archive entries are not supported");
    }
    // Keep framing and link checks independent of the decoder's numeric syntax.
    if (key === "size") {
      const declared = Number(value.toString("utf8"));
      if (declared >= 0) size = declared;
    }
    if (key === "nlink" || key === "SCHILY.nlink") nlink = Number(value.toString("utf8"));
    offset = end;
  }
  return Object.assign(Pax.parseBytes(bytes, previous, global), { size, nlink });
}

function relativeMemberPath(raw: string, directory: boolean, limits: Readonly<FileTransferLimits>): string {
  if (typeof raw !== "string" || /[\x00-\x1f\x7f-\x9f\ufffd\\:]/u.test(raw) || raw.startsWith("/")) {
    throw invalid("Archive member has an unsupported path");
  }
  let path = raw;
  while (path.startsWith("./")) path = path.slice(2);
  if (directory && (path === "." || path === "")) return "";
  if (directory && path.endsWith("/")) path = path.slice(0, -1);
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || /[. ]$/.test(part))) {
    throw invalid("Archive member has an aliased or traversing path");
  }
  if (parts.length > limits.maxDepth || Buffer.byteLength(path) > limits.maxRelativePathBytes) {
    throw new FileTransferError("limit-exceeded", "Archive member path limit exceeded");
  }
  return path;
}

function rejectCompressionMagic(bytes: Buffer): void {
  if ((bytes[0] === 0x1f && bytes[1] === 0x8b) ||
      (bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd) ||
      (bytes[0] === 0x50 && bytes[1] === 0x4b && [0x03, 0x05, 0x07].includes(bytes[2] ?? -1))) {
    throw new FileTransferError("unsupported-archive-format", "Only tar or gzip-compressed tar archives are supported");
  }
}

// The sink owns filesystem authority, closure, and rollback; consume every body and await writes on cancellation.
export async function consumeTarArchive(
  source: Readable,
  sink: TransferTreeSink,
  options: { signal: AbortSignal; limits: Readonly<FileTransferLimits> },
): Promise<{ format: ArchiveFormat }> {
  const { signal, limits } = options;
  validateFileTransferLimits(limits);
  let failure: Error | undefined;
  let gunzip: Gunzip | undefined;
  let compressedInput: Readable | undefined;
  let compressedWriter: Promise<void> | undefined;
  let sourceBytes = 0;
  let decodedBytes = 0;
  let payloadBytes = 0;
  let records = 0;
  let terminalBlocks = 0;
  let extended: Pax | undefined;
  let globalExtended: Pax | undefined;
  let pendingLocalMetadata = false;
  const members = new Map<string, { kind: "file" | "directory" | "implicit"; spelling: string }>();

  function checkFailure(): void {
    if (failure) throw failure;
  }

  function fail(error: unknown): void {
    if (failure) return;
    failure = error instanceof Error ? error : new Error(String(error));
    gunzip?.destroy(failure);
    compressedInput?.destroy(failure);
    source.destroy(failure);
  }

  const handleAbort = () => fail(new FileTransferError("cancelled", "Archive extraction was cancelled"));
  const handleSourceError = (error: Error) => fail(error);
  source.on("error", handleSourceError);
  const sourceSettled = finished(source, { readable: true, writable: false, cleanup: true }).catch(fail);
  signal.addEventListener("abort", handleAbort, { once: true });
  if (signal.aborted) handleAbort();

  function registerMember(path: string, directory: boolean): void {
    const identity = caseFoldForMatch(path.normalize("NFC"));
    const previous = members.get(identity);
    if (previous && !(previous.kind === "implicit" && directory && previous.spelling === path)) {
      throw invalid("Archive contains duplicate or colliding member paths");
    }
    let prefix = "";
    const parts = path.split("/");
    for (let index = 0; index < parts.length - 1; index++) {
      prefix = prefix ? `${prefix}/${parts[index]}` : parts[index]!;
      const prefixIdentity = caseFoldForMatch(prefix.normalize("NFC"));
      const parent = members.get(prefixIdentity);
      if (parent && (parent.kind === "file" || parent.spelling !== prefix)) {
        throw invalid("Archive member traverses a file or aliased directory");
      }
      if (!parent) {
        reserve(members.size, 1, limits.maxEntries, "entry count");
        members.set(prefixIdentity, { kind: "implicit", spelling: prefix });
      }
    }
    if (!previous) reserve(members.size, 1, limits.maxEntries, "entry count");
    members.set(identity, { kind: directory ? "directory" : "file", spelling: path });
  }

  async function acceptBlock(block: Buffer, blocks: AsyncGenerator<Buffer>): Promise<void> {
    checkFailure();
    if (terminalBlocks || isZero(block)) {
      if (pendingLocalMetadata) throw invalid("Archive ends with unapplied entry metadata");
      if (!isZero(block)) throw invalid("Archive has nonzero data after its terminal blocks");
      terminalBlocks++;
      return;
    }
    let header: Header;
    try {
      header = new Header(block, 0, extended, globalExtended);
    } catch (error) {
      throw invalid("Archive header is malformed", error);
    }
    if (!header.cksumValid || !header.path) throw invalid("Archive header checksum or path is invalid");
    records = reserve(records, 1, limits.maxEntries, "record count");
    const size = reserve(0, header.size ?? 0, limits.maxDecodedArchiveBytes, "member size");

    if (META_TYPES.has(header.type)) {
      reserve(0, size, limits.maxArchiveMetaEntryBytes, "metadata bytes");
      if (header.linkpath && header.type !== "ExtendedHeader" && header.type !== "GlobalExtendedHeader") {
        throw invalid("Archive metadata declares a link target");
      }
      if (header.type !== "GlobalExtendedHeader") pendingLocalMetadata = true;
      const pax = header.type === "ExtendedHeader" || header.type === "OldExtendedHeader" || header.type === "GlobalExtendedHeader";
      if (!size) {
        if (!pax) throw invalid("Archive long path metadata is empty");
        return;
      }
      const buffer = Buffer.alloc(size);
      for (let offset = 0; offset < size; offset += TAR_BLOCK_BYTES) {
        const next = await readBodyBlock(blocks);
        next.copy(buffer, offset);
        if (!isZero(next.subarray(Math.min(TAR_BLOCK_BYTES, size - offset)))) {
          throw invalid("Archive metadata padding is nonzero");
        }
      }
      if (pax) {
        if (header.type === "GlobalExtendedHeader") globalExtended = readPax(buffer, globalExtended, true);
        else extended = readPax(buffer, extended, false);
      } else {
        const nul = buffer.indexOf(0);
        if (nul >= 0 && !isZero(buffer.subarray(nul))) throw invalid("Archive long path contains an embedded NUL");
        const path = decodeMetadata(nul < 0 ? buffer : buffer.subarray(0, nul));
        relativeMemberPath(path, true, limits);
        extended = Object.assign(extended ?? new Pax({}), { path });
      }
      return;
    }

    const directory = header.type === "Directory";
    if (!directory && header.type !== "File" && header.type !== "OldFile") {
      throw new FileTransferError("unsupported-entry", "Archive entry type is not supported");
    }
    // Ordinary members require an empty raw link field, including bytes after its first NUL.
    if (!isZero(block.subarray(157, 257))) throw invalid("Archive member declares a link target");
    const entry = new EntryData(header, extended, globalExtended);
    if (entry.linkpath || extended?.linkpath || globalExtended?.linkpath ||
        (entry.nlink !== undefined && entry.nlink > 1) ||
        (extended?.nlink !== undefined && extended.nlink > 1) ||
        (globalExtended?.nlink !== undefined && globalExtended.nlink > 1)) {
      throw new FileTransferError("unsupported-entry", "Linked archive entries are not supported");
    }
    if ((globalExtended?.size ?? extended?.size ?? size) !== size) {
      throw invalid("Archive entry framing disagrees with effective metadata");
    }
    if (!extended?.path) validateHeaderStrings(block);
    const path = relativeMemberPath(entry.path, directory, limits);
    // Require zero directory size in source headers so decoder normalization cannot disguise a body as EOF.
    if (directory && !hasZeroSizeField(block)) throw invalid("Archive directory declares a body");
    pendingLocalMetadata = false;
    extended = undefined;
    registerMember(path, directory);
    if (directory) {
      await sink.directory(path);
      checkFailure();
      return;
    }

    reserve(payloadBytes, size, limits.maxPayloadBytes, "payload bytes");
    let exhausted = false;
    async function* body(): AsyncGenerator<Uint8Array> {
      for (let remaining = size; remaining > 0;) {
        const block = await readBodyBlock(blocks);
        const chunk = block.subarray(0, Math.min(TAR_BLOCK_BYTES, remaining));
        remaining -= chunk.byteLength;
        payloadBytes = reserve(payloadBytes, chunk.byteLength, limits.maxPayloadBytes, "payload bytes");
        yield chunk;
      }
      checkFailure();
      exhausted = true;
    }
    await sink.file(path, body(), { expectedBytes: size, ownerExecutable: Boolean((entry.mode ?? 0) & 0o100) });
    checkFailure();
    if (!exhausted) throw new Error("Archive sink did not consume the complete entry body");
  }

  async function readBodyBlock(blocks: AsyncGenerator<Buffer>): Promise<Buffer> {
    const next = await blocks.next();
    checkFailure();
    if (next.done) throw invalid("Archive member body is truncated");
    return next.value;
  }

  async function* archiveBlocks(decoded: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
    let block = Buffer.alloc(TAR_BLOCK_BYTES);
    let used = 0;
    let firstBlock = true;
    for await (const bytes of decoded) {
      checkFailure();
      decodedBytes = reserve(decodedBytes, bytes.byteLength, limits.maxDecodedArchiveBytes, "decoded bytes");
      for (let offset = 0; offset < bytes.length;) {
        const amount = Math.min(TAR_BLOCK_BYTES - used, bytes.length - offset);
        bytes.copy(block, used, offset, offset + amount);
        used += amount;
        offset += amount;
        if (firstBlock && used >= 4) rejectCompressionMagic(block.subarray(0, used));
        if (used === TAR_BLOCK_BYTES) {
          firstBlock = false;
          yield block;
          checkFailure();
          block = Buffer.alloc(TAR_BLOCK_BYTES);
          used = 0;
        }
      }
    }
    if (used) throw invalid("Archive is truncated");
  }

  async function* sourceChunks(): AsyncGenerator<Buffer> {
    for await (const chunk of source) {
      checkFailure();
      if (!(chunk instanceof Uint8Array)) throw invalid("Archive source must be a binary stream");
      sourceBytes = reserve(sourceBytes, chunk.byteLength, limits.maxArchiveInputBytes, "input bytes");
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      for (let offset = 0; offset < bytes.length; offset += limits.bufferBytes) {
        checkFailure();
        yield bytes.subarray(offset, offset + limits.bufferBytes);
      }
    }
  }

  try {
    checkFailure();
    const chunks = sourceChunks();
    let initial: Buffer = Buffer.alloc(0);
    while (initial.length < 4) {
      const next = await chunks.next();
      if (next.done) break;
      initial = initial.length ? Buffer.concat([initial, next.value]) : next.value;
    }
    const format: ArchiveFormat = initial[0] === 0x1f && initial[1] === 0x8b ? "tar.gz" : "tar";
    async function* input(): AsyncGenerator<Buffer> {
      yield initial;
      yield* chunks;
    }
    let decoded: AsyncIterable<Buffer> = input();
    if (format === "tar.gz") {
      const gunzipOptions = { chunkSize: Math.max(64, limits.bufferBytes), readableHighWaterMark: limits.bufferBytes, writableHighWaterMark: limits.bufferBytes };
      gunzip = createGunzip(gunzipOptions);
      gunzip.on("error", (error) => fail(invalid("Gzip stream is corrupt or incomplete", error)));
      compressedInput = Readable.from(input(), { objectMode: false, highWaterMark: limits.bufferBytes });
      compressedWriter = pipeline(compressedInput, gunzip).catch(fail);
      decoded = gunzip;
    } else {
      rejectCompressionMagic(initial);
    }
    const blocks = archiveBlocks(decoded);
    for await (const block of blocks) await acceptBlock(block, blocks);
    await compressedWriter;
    await sourceSettled;
    checkFailure();
    // Gunzip can ignore input after NUL; require consumed-input count to cover the entire settled source.
    if (gunzip && gunzip.bytesWritten !== sourceBytes) throw invalid("Gzip stream contains unconsumed trailing data");
    if (terminalBlocks < 2) throw invalid("Archive lacks complete terminal blocks");
    return { format };
  } catch (error) {
    fail(error);
    throw failure;
  } finally {
    if (failure) {
      await compressedWriter;
      await sourceSettled;
    }
    signal.removeEventListener("abort", handleAbort);
    source.off("error", handleSourceError);
  }
}
