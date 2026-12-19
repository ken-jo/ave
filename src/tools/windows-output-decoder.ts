import { StringDecoder } from "node:string_decoder";

// Each table maps bytes 0x80 through 0xff in byte order.
const OEM_HIGH_HALF: Readonly<Partial<Record<string, string>>> = {
  ibm437: "\u00c7\u00fc\u00e9\u00e2\u00e4\u00e0\u00e5\u00e7\u00ea\u00eb\u00e8\u00ef\u00ee\u00ec\u00c4\u00c5" +
    "\u00c9\u00e6\u00c6\u00f4\u00f6\u00f2\u00fb\u00f9\u00ff\u00d6\u00dc\u00a2\u00a3\u00a5\u20a7\u0192" +
    "\u00e1\u00ed\u00f3\u00fa\u00f1\u00d1\u00aa\u00ba\u00bf\u2310\u00ac\u00bd\u00bc\u00a1\u00ab\u00bb" +
    "\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255d\u255c\u255b\u2510" +
    "\u2514\u2534\u252c\u251c\u2500\u253c\u255e\u255f\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u2567" +
    "\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256b\u256a\u2518\u250c\u2588\u2584\u258c\u2590\u2580" +
    "\u03b1\u00df\u0393\u03c0\u03a3\u03c3\u00b5\u03c4\u03a6\u0398\u03a9\u03b4\u221e\u03c6\u03b5\u2229" +
    "\u2261\u00b1\u2265\u2264\u2320\u2321\u00f7\u2248\u00b0\u2219\u00b7\u221a\u207f\u00b2\u25a0\u00a0",
  ibm850: "\u00c7\u00fc\u00e9\u00e2\u00e4\u00e0\u00e5\u00e7\u00ea\u00eb\u00e8\u00ef\u00ee\u00ec\u00c4\u00c5" +
    "\u00c9\u00e6\u00c6\u00f4\u00f6\u00f2\u00fb\u00f9\u00ff\u00d6\u00dc\u00f8\u00a3\u00d8\u00d7\u0192" +
    "\u00e1\u00ed\u00f3\u00fa\u00f1\u00d1\u00aa\u00ba\u00bf\u00ae\u00ac\u00bd\u00bc\u00a1\u00ab\u00bb" +
    "\u2591\u2592\u2593\u2502\u2524\u00c1\u00c2\u00c0\u00a9\u2563\u2551\u2557\u255d\u00a2\u00a5\u2510" +
    "\u2514\u2534\u252c\u251c\u2500\u253c\u00e3\u00c3\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u00a4" +
    "\u00f0\u00d0\u00ca\u00cb\u00c8\u0131\u00cd\u00ce\u00cf\u2518\u250c\u2588\u2584\u00a6\u00cc\u2580" +
    "\u00d3\u00df\u00d4\u00d2\u00f5\u00d5\u00b5\u00fe\u00de\u00da\u00db\u00d9\u00fd\u00dd\u00af\u00b4" +
    "\u00ad\u00b1\u2017\u00be\u00b6\u00a7\u00f7\u00b8\u00b0\u00a8\u00b7\u00b9\u00b3\u00b2\u25a0\u00a0",
  ibm852: "\u00c7\u00fc\u00e9\u00e2\u00e4\u016f\u0107\u00e7\u0142\u00eb\u0150\u0151\u00ee\u0179\u00c4\u0106" +
    "\u00c9\u0139\u013a\u00f4\u00f6\u013d\u013e\u015a\u015b\u00d6\u00dc\u0164\u0165\u0141\u00d7\u010d" +
    "\u00e1\u00ed\u00f3\u00fa\u0104\u0105\u017d\u017e\u0118\u0119\u00ac\u017a\u010c\u015f\u00ab\u00bb" +
    "\u2591\u2592\u2593\u2502\u2524\u00c1\u00c2\u011a\u015e\u2563\u2551\u2557\u255d\u017b\u017c\u2510" +
    "\u2514\u2534\u252c\u251c\u2500\u253c\u0102\u0103\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u00a4" +
    "\u0111\u0110\u010e\u00cb\u010f\u0147\u00cd\u00ce\u011b\u2518\u250c\u2588\u2584\u0162\u016e\u2580" +
    "\u00d3\u00df\u00d4\u0143\u0144\u0148\u0160\u0161\u0154\u00da\u0155\u0170\u00fd\u00dd\u0163\u00b4" +
    "\u00ad\u02dd\u02db\u02c7\u02d8\u00a7\u00f7\u00b8\u00b0\u00a8\u02d9\u0171\u0158\u0159\u25a0\u00a0",
};

const OEM_LABELS: Readonly<Record<number, string>> = {
  437: "ibm437",
  850: "ibm850",
  852: "ibm852",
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
    return label === undefined || OEM_HIGH_HALF[label] !== undefined ? label : new TextDecoder(label).encoding;
  } catch {
    return undefined;
  }
}

function createOemDecoder(label: string): { decode(bytes?: Buffer, options?: TextDecodeOptions): string } {
  const highHalf = OEM_HIGH_HALF[label];
  if (highHalf === undefined) return new TextDecoder(label);
  return {
    decode(bytes?: Buffer): string {
      let text = "";
      if (bytes) {
        for (const byte of bytes) text += byte < 0x80 ? String.fromCharCode(byte) : highHalf[byte - 0x80];
      }
      return text;
    },
  };
}

function strictPrefix(bytes: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: true });
}

/** The live decoder commits to OEM once. Replay uses that stream's final encoding. */
export class WindowsOutputDecoder {
  private readonly utf8 = new StringDecoder("utf8");
  private pending: Buffer = Buffer.alloc(0);
  private oem?: ReturnType<typeof createOemDecoder>;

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
      this.oem = createOemDecoder(label);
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
      this.oem = createOemDecoder(label);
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
    if (label) this.oem = createOemDecoder(label);
    const text = this.oem?.decode(this.pending) ?? this.pending.toString("utf8");
    this.pending = Buffer.alloc(0);
    return text;
  }

  replay(): StringDecoder | ReturnType<typeof createOemDecoder> {
    const label = this.finalLabel ?? (this.oem ? this.oemLabel : undefined);
    return label ? createOemDecoder(label) : new StringDecoder("utf8");
  }
}
