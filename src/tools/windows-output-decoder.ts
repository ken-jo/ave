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

  private invalid = false;
  private finalLabel?: string;

  constructor(private readonly label?: string | (() => string | undefined)) {}

  get needsOem(): boolean { return this.invalid; }

  selectFinalEncoding(label: string | undefined): void {
    if (this.invalid) this.finalLabel = label;
  }

  private get oemLabel(): string | undefined {
    return typeof this.label === "function" ? this.label() : this.label;
  }

  get switched(): boolean { return this.oem !== undefined || this.finalLabel !== undefined; }

  write(chunk: Buffer): string {
    if (this.oem) return this.oem.decode(chunk, { stream: true });
    if (chunk.length === 0) return "";
    const label = this.oemLabel;
    if (this.invalid) {
      if (!label) return this.utf8.write(chunk);
      this.oem = new TextDecoder(label);
      return this.utf8.end() + this.oem.decode(chunk, { stream: true });
    }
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
      this.invalid = true;
      if (!label) return prefix + this.utf8.write(bytes.subarray(Buffer.byteLength(prefix)));
      this.oem = new TextDecoder(label);
      return prefix + this.oem.decode(bytes.subarray(Buffer.byteLength(prefix)), { stream: true });
    }
    this.pending = Buffer.from(bytes.subarray(Buffer.byteLength(prefix)));
    return prefix;
  }

  end(): string {
    if (this.oem) return this.oem.decode();
    if (this.invalid) return this.utf8.end();
    if (this.pending.length === 0) return "";
    // At EOF an unfinished sequence is invalid, unlike at a chunk boundary.
    this.invalid = true;
    const label = this.oemLabel;
    if (label) this.oem = new TextDecoder(label);
    const text = this.oem?.decode(this.pending) ?? this.pending.toString("utf8");
    this.pending = Buffer.alloc(0);
    return text;
  }

  replay(): StringDecoder | TextDecoder {
    const label = this.finalLabel ?? (this.oem ? this.oemLabel : undefined);
    return label ? new TextDecoder(label) : new StringDecoder("utf8");
  }
}
