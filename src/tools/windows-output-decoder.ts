import { StringDecoder } from "node:string_decoder";

const OEM_LABELS: Readonly<Record<number, string>> = {
  437: "ibm437",
  850: "ibm850",
  866: "ibm866",
  874: "windows-874",
  932: "shift_jis",
  936: "gbk",
  949: "euc-kr",
  950: "big5",
  54936: "gb18030",
};

export function resolveOemLabel(query: () => number): string | undefined {
  try {
    const label = OEM_LABELS[query()];
    return label === undefined ? undefined : new TextDecoder(label).encoding;
  } catch {
    return undefined;
  }
}

function strictPrefix(bytes: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: true });
}

/** The live decoder commits to OEM once. Replay uses that stream's final encoding. */
export class WindowsOutputDecoder {
  private readonly utf8 = new StringDecoder("utf8");
  private pending: Buffer = Buffer.alloc(0);
  private oem?: TextDecoder;

  constructor(private readonly oemLabel?: string) {}

  get switched(): boolean { return this.oem !== undefined; }

  write(chunk: Buffer): string {
    if (this.oem) return this.oem.decode(chunk, { stream: true });
    if (!this.oemLabel || chunk.length === 0) return this.utf8.write(chunk);
    const bytes = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    let prefix: string;
    try {
      prefix = strictPrefix(bytes);
    } catch {
      // Find the longest prefix that is valid or ends in an incomplete sequence.
      let low = 0;
      let high = bytes.length;
      while (low + 1 < high) {
        const mid = (low + high) >>> 1;
        try { strictPrefix(bytes.subarray(0, mid)); low = mid; }
        catch { high = mid; }
      }
      prefix = strictPrefix(bytes.subarray(0, low));
      this.pending = Buffer.alloc(0);
      this.oem = new TextDecoder(this.oemLabel);
      return prefix + this.oem.decode(bytes.subarray(Buffer.byteLength(prefix)), { stream: true });
    }
    this.pending = Buffer.from(bytes.subarray(Buffer.byteLength(prefix)));
    return prefix;
  }

  end(): string {
    if (this.oem) return this.oem.decode();
    if (!this.oemLabel) return this.utf8.end();
    if (this.pending.length === 0) return "";
    // At EOF an unfinished sequence is invalid, unlike at a chunk boundary.
    this.oem = new TextDecoder(this.oemLabel);
    const text = this.oem.decode(this.pending);
    this.pending = Buffer.alloc(0);
    return text;
  }

  replay(): StringDecoder | TextDecoder {
    return this.oem && this.oemLabel ? new TextDecoder(this.oemLabel) : new StringDecoder("utf8");
  }
}
