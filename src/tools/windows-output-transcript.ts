import { StringDecoder } from "node:string_decoder";
import { MAX_TOOL_OUTPUT_PENDING_BYTES, MAX_TOOL_RESULT_ARTIFACT_BYTES, type ToolOutputCapture } from "../shared/tool-output-artifact.js";
import { WindowsOutputDecoder } from "./windows-output-decoder.js";

type Stream = "stdout" | "stderr";
const REPLAY_BYTES = MAX_TOOL_OUTPUT_PENDING_BYTES / 32;
const STREAMS = ["stdout", "stderr"] as const;

/** Bounded raw prefix with a bit per byte recording the pipe in arrival order. */
export class WindowsOutputTranscript {
  private bytes: Buffer = Buffer.alloc(0);
  private stderr = new Uint8Array(0);
  private size = 0;
  private observed = 0;
  private ended = false;
  private readonly decoders: Record<Stream, WindowsOutputDecoder>;

  constructor(label: string | (() => string | undefined), private readonly limit: number) {
    this.decoders = { stdout: new WindowsOutputDecoder(label), stderr: new WindowsOutputDecoder(label) };
  }

  get length(): number { return this.observed; }
  get switched(): boolean { return STREAMS.some((stream) => this.decoders[stream].switched); }

  write(stream: Stream, chunk: Buffer): string {
    if (this.ended || chunk.length === 0) return "";
    this.observed += chunk.length;
    const count = Math.min(chunk.length, this.limit - this.size);
    const end = this.size + count;
    if (end > this.bytes.length) {
      const capacity = Math.min(this.limit, Math.max(end, 4096, this.bytes.length * 2));
      const bytes = Buffer.allocUnsafe(capacity);
      this.bytes.copy(bytes, 0, 0, this.size);
      this.bytes = bytes;
      const stderr = new Uint8Array(Math.ceil(capacity / 8));
      stderr.set(this.stderr);
      this.stderr = stderr;
    }
    chunk.copy(this.bytes, this.size, 0, count);
    if (stream === "stderr") {
      for (let index = this.size; index < end; index++) {
        this.stderr[index >>> 3] |= 1 << (index & 7);
      }
    }
    this.size = end;
    return this.decoders[stream].write(chunk);
  }

  end(): string {
    if (this.ended) return "";
    this.ended = true;
    return this.decoders.stdout.end() + this.decoders.stderr.end();
  }

  async resolveEncoding(label: Promise<string | undefined>): Promise<void> {
    if (!STREAMS.some((stream) => this.decoders[stream].needsOem)) return;
    const resolved = await label;
    for (const stream of STREAMS) this.decoders[stream].selectFinalEncoding(resolved);
  }

  private *replay(limit: number): Generator<string> {
    const end = Math.min(limit, this.size);
    const decoders = { stdout: this.decoders.stdout.replay(), stderr: this.decoders.stderr.replay() };
    const isStderr = (index: number) => (this.stderr[index >>> 3] & (1 << (index & 7))) !== 0;
    for (let start = 0; start < end;) {
      const boundary = Math.min(end, start + REPLAY_BYTES);
      let text = "";
      while (start < boundary) {
        const stderr = isStderr(start);
        let next = start + 1;
        while (next < boundary && isStderr(next) === stderr) next++;
        const decoder = decoders[stderr ? "stderr" : "stdout"];
        const bytes = this.bytes.subarray(start, next);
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
    return [...this.replay(limit)].join("");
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
