export const MAX_OUTPUT_CHARS = 200_000;
const PAGE_CHARS = 4096;

/** A shell's combined stdout/stderr tail. Cursors are absolute UTF-16 offsets, including dropped output. */
export class ShellOutputTail {
  private readonly pages: string[] = [];
  private size = 0;
  private offset: number;

  constructor(initial: string | ShellOutputTail = "", start = 0) {
    if (typeof initial === "string") {
      this.offset = start;
      this.append(initial);
    } else {
      // A background owner takes a snapshot at registration. Share only the immutable
      // strings, so neither a failed handoff nor later writes can mutate the other tail.
      this.offset = initial.start;
      this.size = initial.length;
      this.pages.push(...initial.pages);
    }
  }

  get length(): number { return this.size; }
  get start(): number { return this.offset; }
  get end(): number { return this.offset + this.size; }

  append(chunk: string): void {
    if (!chunk) return;
    // Coalesce short writes. Each pair of adjacent pages totals more than PAGE_CHARS
    // (except at the cut), so even single-character streams keep fewer than 100 pages.
    const last = this.pages.at(-1);
    if (last && last.length + chunk.length <= PAGE_CHARS) this.pages[this.pages.length - 1] = last + chunk;
    else this.pages.push(chunk);
    this.size += chunk.length;
    if (this.size <= MAX_OUTPUT_CHARS) return;

    const overflow = this.size - MAX_OUTPUT_CHARS;
    this.offset += overflow;
    this.size -= overflow;
    let cut = overflow;
    let first = this.pages[0] ?? "";
    while (first && cut >= first.length) {
      cut -= first.length;
      this.pages.shift();
      first = this.pages[0] ?? "";
    }
    // Check even when cut === 0, in case a surrogate pair straddles two pages.
    if (/[\uDC00-\uDFFF]/u.test(first[cut] ?? "")) {
      cut++;
      this.size--;
      this.offset++;
    }
    if (cut === first.length) this.pages.shift();
    else if (cut > 0) {
      const tail = first.slice(cut);
      // A slice can retain the original backing store of a single oversized write.
      this.pages[0] = first.length > MAX_OUTPUT_CHARS ? Buffer.from(tail, "utf16le").toString("utf16le") : tail;
    }
  }

  /** Polling readers usually need only the last page. Join the whole tail only for a full read. */
  read(cursor = this.start): string {
    if (cursor >= this.end) return "";
    if (cursor <= this.start) {
      // Cache the joined text in place of its pages, not alongside another full tail.
      if (this.pages.length > 1) {
        this.pages[0] = this.pages.join("");
        this.pages.length = 1;
      }
      return this.pages[0] ?? "";
    }
    let needed = this.end - cursor;
    for (let i = this.pages.length - 1; i >= 0; i--) {
      const page = this.pages[i] ?? "";
      if (needed <= page.length) {
        const prefix = page.slice(-needed);
        return i === this.pages.length - 1 ? prefix : prefix + this.pages.slice(i + 1).join("");
      }
      needed -= page.length;
    }
    return "";
  }
}
