import { randomUUID } from "node:crypto";
import { closeSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { ensureAveScratchDir } from "../shared/ave-scratch.js";
import { StringDecoder } from "node:string_decoder";
import { MAX_TOOL_OUTPUT_PENDING_BYTES, MAX_TOOL_RESULT_ARTIFACT_BYTES, type ToolOutputCapture } from "../shared/tool-output-artifact.js";
import { WindowsOutputDecoder } from "./windows-output-decoder.js";

type Stream = "stdout" | "stderr";
// A record holds 8 KiB of raw data and one pipe bit per byte.
const RAW_BLOCK_BYTES = MAX_TOOL_OUTPUT_PENDING_BYTES / 32;
const RECORD_BYTES = RAW_BLOCK_BYTES + RAW_BLOCK_BYTES / 8;
const openSpools = new FinalizationRegistry<number>((fd) => closeSync(fd));

function openSpool(): number {
  const scratch = ensureAveScratchDir();
  if (!scratch.ok) throw new Error("Shell output scratch directory is unavailable");
  const path = join(scratch.path, `shell-output-${randomUUID()}`);
  const fd = openSync(path, "wx+", 0o600);
  try {
    // Keep the open file usable while removing its directory entry.
    unlinkSync(path);
    return fd;
  } catch (error) {
    closeSync(fd);
    unlinkSync(path);
    throw error;
  }
}
const STREAMS = ["stdout", "stderr"] as const;

/** Bounded raw prefix with a bit per byte recording the pipe in arrival order. */
export class WindowsOutputTranscript {
  private record?: Buffer;
  private readonly fallbackRecords: Buffer[] = [];
  private fd?: number;
  private storedBlocks = 0;
  private storageFailed = false;
  private size = 0;
  private observed = 0;
  private ended = false;
  private readonly decoders: Record<Stream, WindowsOutputDecoder>;

  constructor(
    label: string | (() => string | undefined),
    private readonly limit: number,
    private readonly fallbackLimit = 0,
  ) {
    this.decoders = { stdout: new WindowsOutputDecoder(label), stderr: new WindowsOutputDecoder(label) };
  }

  get length(): number { return this.observed; }
  isTruncated(limit: number): boolean { return this.observed > Math.min(limit, this.size); }
  get needsOem(): boolean { return STREAMS.some((stream) => this.decoders[stream].needsOem); }
  get switched(): boolean { return STREAMS.some((stream) => this.decoders[stream].switched); }

  write(stream: Stream, chunk: Buffer): string {
    if (this.ended || chunk.length === 0) return "";
    this.observed += chunk.length;
    let limit = this.storageFailed ? Math.min(this.limit, this.fallbackLimit) : this.limit;
    for (let offset = 0; offset < chunk.length && this.size < limit;) {
      this.record ??= Buffer.alloc(RECORD_BYTES);
      if (this.size > 0 && this.size % RAW_BLOCK_BYTES === 0 && !this.storageFailed) {
        const record = this.record;
        try {
          if (this.fd === undefined) {
            this.fd = openSpool();
            openSpools.register(this, this.fd, this);
          }
          const position = this.storedBlocks * RECORD_BYTES;
          let written = 0;
          while (written < RECORD_BYTES) {
            const size = writeSync(this.fd, record, written, RECORD_BYTES - written, position + written);
            if (size === 0) throw new Error("Shell output scratch write made no progress");
            written += size;
          }
          this.storedBlocks++;
          record.fill(0, RAW_BLOCK_BYTES);
        } catch {
          this.storageFailed = true;
          limit = Math.min(limit, this.fallbackLimit);
          if (this.size >= limit) break;
        }
      }
      const used = this.size % RAW_BLOCK_BYTES;
      if (this.storageFailed && used === 0) {
        // Keep only the bounded display prefix in memory after a spool failure.
        this.fallbackRecords.push(this.record);
        this.record = Buffer.alloc(RECORD_BYTES);
      }
      const record = this.record;
      const copied = Math.min(chunk.length - offset, limit - this.size, RAW_BLOCK_BYTES - used);
      chunk.copy(record, used, offset, offset + copied);
      if (stream === "stderr") {
        for (let index = used; index < used + copied; index++) {
          record[RAW_BLOCK_BYTES + (index >>> 3)] |= 1 << (index & 7);
        }
      }
      offset += copied;
      this.size += copied;
    }
    return this.decoders[stream].write(chunk);
  }

  end(): string {
    if (this.ended) return "";
    this.ended = true;
    return this.decoders.stdout.end() + this.decoders.stderr.end();
  }

  async resolveEncoding(label: Promise<string | undefined>): Promise<void> {
    if (!this.needsOem) return;
    const resolved = await label;
    for (const stream of STREAMS) this.decoders[stream].selectFinalEncoding(resolved);
  }

  dispose(): void {
    openSpools.unregister(this);
    if (this.fd !== undefined) closeSync(this.fd);
    this.fd = undefined;
    this.record = undefined;
    this.fallbackRecords.length = 0;
  }

  private *replay(limit: number): Generator<string> {
    const end = Math.min(limit, this.size);
    const decoders = { stdout: this.decoders.stdout.replay(), stderr: this.decoders.stderr.replay() };
    const memoryRecord = this.record;
    const fd = this.fd;
    const diskRecord = fd === undefined ? undefined : Buffer.allocUnsafe(RECORD_BYTES);
    for (let offset = 0; offset < end; offset += RAW_BLOCK_BYTES) {
      const block = offset / RAW_BLOCK_BYTES;
      let record = this.fallbackRecords[block - this.storedBlocks] ?? memoryRecord;
      if (fd !== undefined && diskRecord && block < this.storedBlocks) {
        record = diskRecord;
        let read = 0;
        while (read < RECORD_BYTES) {
          const size = readSync(fd, record, read, RECORD_BYTES - read, block * RECORD_BYTES + read);
          if (size === 0) throw new Error("Shell output scratch record is incomplete");
          read += size;
        }
      }
      if (!record) throw new Error("Shell output replay was disposed");
      const boundary = Math.min(end - offset, RAW_BLOCK_BYTES);
      const isStderr = (index: number) => (record[RAW_BLOCK_BYTES + (index >>> 3)] & (1 << (index & 7))) !== 0;
      let text = "";
      for (let start = 0; start < boundary;) {
        const stderr = isStderr(start);
        let next = start + 1;
        while (next < boundary && isStderr(next) === stderr) next++;
        const decoder = decoders[stderr ? "stderr" : "stdout"];
        const bytes = record.subarray(start, next);
        text += decoder instanceof StringDecoder ? decoder.write(bytes) : decoder.decode(bytes, { stream: true });
        start = next;
      }
      if (text.length > 0) yield text;
    }
    if (this.ended && end === this.observed) {
      for (const stream of STREAMS) {
        const decoder = decoders[stream];
        yield decoder instanceof StringDecoder ? decoder.end() : decoder.decode();
      }
    }
  }

  text(limit: number): string {
    return [...this.replay(Math.min(limit, MAX_TOOL_OUTPUT_PENDING_BYTES / 4))].join("");
  }

  private *artifactChunks(): Generator<Buffer, boolean> {
    let remaining = MAX_TOOL_RESULT_ARTIFACT_BYTES;
    for (const text of this.replay(this.size)) {
      const bytes = Buffer.from(text);
      if (bytes.length > remaining) {
        if (remaining > 0) yield bytes.subarray(0, remaining);
        return true;
      }
      remaining -= bytes.length;
      if (bytes.length > 0) yield bytes;
    }
    return this.observed > this.size;
  }

  backgroundTail(maxChars: number): { output: string; outputStart: number; truncated: boolean } {
    const chunks = this.artifactChunks();
    const decoder = new StringDecoder("utf8");
    let output = "";
    let outputStart = 0;
    let part = chunks.next();
    while (!part.done) {
      const combined = output + decoder.write(part.value);
      let start = Math.max(0, combined.length - maxChars);
      if (start > 0 && /[\uDC00-\uDFFF]/u.test(combined[start] ?? "")) start++;
      output = combined.slice(start);
      outputStart += start;
      part = chunks.next();
    }
    return { output, outputStart, truncated: outputStart > 0 || part.value };
  }

  async publish(capture: ToolOutputCapture, interrupted: boolean): ReturnType<ToolOutputCapture["finish"]> {
    const chunks = this.artifactChunks();
    let part = chunks.next();
    while (!part.done) {
      if (!capture.append(part.value)) await capture.waitForDrain();
      part = chunks.next();
    }
    return part.value ? capture.finish(interrupted, true) : capture.finish(interrupted);
  }
}
