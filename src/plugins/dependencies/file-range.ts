import { closeSync, fstatSync, readSync } from "node:fs";
import { openReadOnlyFile, openReadOnlyFileSync } from "../../shared/ave-home-authority.js";

const PAGE_BYTES = 128 * 1024;

/** A small read window for binary headers and decoder history. Returned views are borrowed until the next read. */
export class FileRange {
  private readonly page = Buffer.allocUnsafe(PAGE_BYTES);
  private start = 0;
  private end = 0;

  constructor(private readonly fd: number, readonly length: number, private readonly offset = 0) {}

  slice(start: number, size: number): FileRange {
    return new FileRange(this.fd, size, this.offset + start);
  }

  read(at: number, size: number): Buffer {
    if (!Number.isSafeInteger(at) || at < 0 || size < 0 || at + size > this.length || size > PAGE_BYTES) {
      throw new RangeError("invalid binary read");
    }
    if (at < this.start || at + size > this.end) {
      this.start = at;
      this.end = at;
      const count = Math.min(PAGE_BYTES, this.length - at);
      while (this.end < at + size) {
        const n = readSync(this.fd, this.page, this.end - at, count - (this.end - at), this.offset + this.end);
        if (!n) throw new RangeError("truncated binary file");
        this.end += n;
      }
    }
    return this.page.subarray(at - this.start, at - this.start + size);
  }

  byte(at: number): number {
    if (at < this.start || at >= this.end) this.read(at, 1);
    return this.page[at - this.start];
  }
}

export async function withFileRange(path: string, length: number, consume: (range: FileRange) => Promise<void>): Promise<void> {
  const file = await openReadOnlyFile(path);
  try {
    await consume(new FileRange(file.fd, length));
  } finally {
    await file.close();
  }
}

export function inspectBinary<T>(source: Buffer | { file: string }, parse: (data: Buffer | FileRange) => T): T {
  if (Buffer.isBuffer(source)) return parse(source);
  const fd = openReadOnlyFileSync(source.file);
  try {
    return parse(new FileRange(fd, fstatSync(fd).size));
  } finally {
    closeSync(fd);
  }
}
