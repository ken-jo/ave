import { hash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";

export const BLOCK = 65536;
const SEGMENT = 4 * 1024 * 1024;
export const SESSION_LIMIT = 256 * 1024 * 1024;
const HEADER = 24;
export const ROOT_BYTES = 4096;
const FORMAT = 1;
const NORMALIZATION = 1;
const PROJECTION = 3;
const POINTER = 64;
const CHILD = POINTER + 88;
const MANIFEST = 255;

// Fixed widths keep a record wholly inside one verified block. The first word is the sort key,
// followed by a tie breaker for reverse postings. Turn leaves carry the four display counts.
export const TABLES = {
  rows: 80, turns: 104, navigation: 32, ids: 16, tools: 32, blocks: 40, checkpoints: 40, schedules: 40, skipped: 40, claims: 16,
  resultFields: 40,
} as const;
export type Table = keyof typeof TABLES;
const KINDS = Object.keys(TABLES) as Table[];
type Totals = [number, number, number, number, number];
export interface SourceVersion {
  dev: bigint; ino: bigint; size: number; mtime: bigint; ctime: bigint;
  complete: number; provisional: number; live: boolean;
}
export interface Pointer { segment: string; offset: number; length: number; digest: string }
export interface IndexRoot {
  key: string; generation: string; commit: number; policy: string;
  sources: (SourceVersion | null)[]; checkpoint: number; totals: Totals;
  rows: number; lines: number; frontier: number; recovered: boolean; manifest: Pointer;
}
export type IndexCode = "disabled" | "scope" | "stale" | "cursor" | "unavailable" | "corrupt" | "resource";
export class TranscriptIndexError extends Error {
  constructor(readonly code: IndexCode) { super(`Transcript index ${code}`); }
}
export function check(valid: unknown, code: IndexCode = "corrupt"): asserts valid {
  if (!valid) throw new TranscriptIndexError(code);
}
export const digest = (data: Uint8Array) => hash("sha256", data, "hex");
const fingerprintBytes = (id: string) => hash("sha256", Buffer.from(id, "utf16le"), "buffer");
export const fingerprint = (id: string) => fingerprintBytes(id).readBigUInt64LE();
export function writeFingerprint(bytes: Buffer, id: string) {
  fingerprintBytes(id).copy(bytes, 0, 0, 8);
}
export const randomId = () => randomBytes(16).toString("hex");
export const segmentName = (generation: string, id: string) => `s-${generation}-${id}`;

function safe(n: number) {
  check(Number.isSafeInteger(n) && n >= 0);
  return n;
}
// Counts and positions are safe integers. Encode their two little-endian words
// directly, retaining the same unsigned 64-bit format for existing indexes.
const WORD = 2 ** 32;
export function put(bytes: Buffer, offset: number, value: number) {
  safe(value);
  bytes.writeUInt32LE(value >>> 0, offset);
  bytes.writeUInt32LE(Math.floor(value / WORD), offset + 4);
}
export function get(bytes: Buffer, offset: number) {
  return safe(bytes.readUInt32LE(offset) + WORD * bytes.readUInt32LE(offset + 4));
}
export function version(s: BigIntStats, live = false): SourceVersion {
  check(s.isFile() && s.nlink === 1n, "unavailable");
  const size = safe(Number(s.size));
  return { dev: s.dev, ino: s.ino, size, mtime: s.mtimeNs, ctime: s.ctimeNs, complete: size, provisional: size, live };
}
export function sourceVersion(path?: string, live = false) {
  const stat = path && lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return stat ? version(stat, live) : null;
}
export function same(a: SourceVersion | null, b: SourceVersion | null) {
  return a === b || !!(a && b && a.ino === b.ino && a.dev === b.dev && a.size === b.size &&
    a.mtime === b.mtime && a.ctime === b.ctime && a.live === b.live);
}
function hex(b: Buffer, at: number, length: number, value: string) {
  check(value.length === length * 2 && /^[a-f0-9]+$/.test(value));
  b.write(value, at, length, "hex");
}
function writePointer(b: Buffer, at: number, p: Pointer) {
  hex(b, at, 16, p.segment);
  put(b, at + 16, p.offset);
  put(b, at + 24, p.length);
  hex(b, at + 32, 32, p.digest);
}
function readPointer(b: Buffer, at: number): Pointer {
  const offset = get(b, at + 16), length = get(b, at + 24);
  check(length >= HEADER && length <= BLOCK && offset + length <= SEGMENT);
  return { segment: b.toString("hex", at, at + 16), offset, length, digest: b.toString("hex", at + 32, at + 64) };
}
export function encodeRoot(root: IndexRoot) {
  const b = Buffer.alloc(ROOT_BYTES);
  b.write("AVETR001");
  b.writeUInt32LE(FORMAT, 8);
  b.writeUInt32LE(NORMALIZATION, 12);
  b.writeUInt32LE(PROJECTION, 16);
  b.writeUInt32LE(Number(root.recovered), 20);
  hex(b, 24, 32, root.key);
  hex(b, 56, 16, root.generation);
  put(b, 72, root.commit);
  hex(b, 80, 32, root.policy);
  check(root.sources.length === 4);
  root.sources.forEach((s, i) => {
    if (!s) return;
    const at = 112 + i * 72;
    put(b, at, s.live ? 3 : 1);
    b.writeBigUInt64LE(s.dev, at + 8);
    b.writeBigUInt64LE(s.ino, at + 16);
    put(b, at + 24, s.size);
    b.writeBigInt64LE(s.mtime, at + 32);
    b.writeBigInt64LE(s.ctime, at + 40);
    put(b, at + 48, s.size);
    put(b, at + 56, s.complete);
    put(b, at + 64, s.provisional);
  });
  [root.checkpoint, ...root.totals, root.rows, root.lines, root.frontier].forEach((v, i) => { put(b, 400 + 8 * i, v); });
  writePointer(b, 472, root.manifest);
  hex(b, 4064, 32, digest(b.subarray(0, 4064)));
  return b;
}
function readTotals(b: Buffer, at: number): Totals {
  return [get(b, at), get(b, at + 8), get(b, at + 16), get(b, at + 24), get(b, at + 32)];
}
function decodeRoot(b: Buffer): IndexRoot {
  check(b.length === ROOT_BYTES && b.toString("utf8", 0, 8) === "AVETR001"
    && b.readUInt32LE(8) === FORMAT && b.readUInt32LE(12) === NORMALIZATION
    && b.readUInt32LE(16) === PROJECTION && digest(b.subarray(0, 4064)) === b.toString("hex", 4064));
  const sources = Array.from({ length: 4 }, (_, i) => {
    const at = 112 + 72 * i;
    const flags = get(b, at);
    if (!flags) return null;
    const size = get(b, at + 24), complete = get(b, at + 56), provisional = get(b, at + 64);
    check(size === get(b, at + 48) && complete <= size && provisional <= complete);
    return { live: flags === 3, dev: b.readBigUInt64LE(at + 8), ino: b.readBigUInt64LE(at + 16),
      size, mtime: b.readBigInt64LE(at + 32), ctime: b.readBigInt64LE(at + 40), complete, provisional };
  });
  const root = {
    sources, key: b.toString("hex", 24, 56), generation: b.toString("hex", 56, 72), commit: get(b, 72),
    policy: b.toString("hex", 80, 112), recovered: b.readUInt32LE(20) === 1,
    checkpoint: get(b, 400), totals: readTotals(b, 408), rows: get(b, 448), lines: get(b, 456),
    frontier: get(b, 464), manifest: readPointer(b, 472),
  };
  check(sources[0] && root.commit > 0 && root.frontier <= sources[0].complete
    && root.totals[0] <= root.rows && encodeRoot(root).equals(b));
  return root;
}

export function readAt(path: string, offset: number, length: number, expected?: SourceVersion) {
  const named = sourceVersion(path);
  check(named && (expected ? same(named, expected) : named.size <= SEGMENT) && offset + length <= named.size,
    expected ? "stale" : "corrupt");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = () => version(fstatSync(fd, { bigint: true }));
    check(same(current(), named), "stale");
    const b = Buffer.allocUnsafe(length);
    for (let i = 0; i < length;) {
      const n = readSync(fd, b, i, length - i, offset + i);
      check(n, "stale");
      i += n;
    }
    check(same(current(), named) && same(sourceVersion(path), named), "stale");
    return b;
  } finally { closeSync(fd); }
}

// Parent-side readback uses the same name/descriptor identity checks as readAt.
// Compare bytes directly in bounded blocks instead of hashing two full segments.
export async function verifyWrittenSegment(path: string, data: Uint8Array) {
  const named = version(await lstat(path, { bigint: true }));
  check(named.size === data.length && named.size <= SEGMENT);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = async () => version(await file.stat({ bigint: true }));
    check(same(await current(), named), "stale");
    const block = Buffer.allocUnsafe(Math.min(BLOCK, data.length));
    for (let at = 0; at < data.length;) {
      const { bytesRead } = await file.read(block, 0, Math.min(block.length, data.length - at), at);
      check(bytesRead, "stale");
      check(block.subarray(0, bytesRead).equals(data.subarray(at, at + bytesRead)));
      at += bytesRead;
    }
    check(same(await current(), named) && same(version(await lstat(path, { bigint: true })), named), "stale");
  } finally { await file.close(); }
}

export function readRoot(dir: string) {
  const path = join(dir, "root");
  const source = sourceVersion(path);
  if (!source) return;
  if (source.size !== ROOT_BYTES) return { stamp: [source.ino, source.ctime, source.size].join(":") };
  const bytes = readAt(path, 0, ROOT_BYTES);
  const stamp = digest(bytes);
  try { return { stamp, root: decodeRoot(bytes) }; }
  catch (error) {
    if (error instanceof TranscriptIndexError && error.code === "corrupt") return { stamp };
    throw error;
  }
}

export class Segments {
  // Reference deltas belong to one unpublished root. Never retire a segment
  // just because one of its immutable blocks was replaced.
  readonly references = new Map<string, number>();
  private count(id: string, delta: number) {
    this.references.set(id, (this.references.get(id) ?? 0) + delta);
  }
  retire(p: Pointer) { this.count(p.segment, -1); }
  private id = randomId();
  // Keep immutable tree blocks until the worker owns a transfer slot. This
  // avoids a full extra 4 MiB copy while a prior write is still outstanding.
  private blocks: Buffer[] = [];
  private used = 0;
  written = 0;
  constructor(readonly generation: string, private readonly save: (name: string, blocks: Buffer[], length: number) => void) {}
  flush() {
    if (!this.used) return;
    this.save(segmentName(this.generation, this.id), this.blocks, this.used);
    this.blocks = [];
    this.used = 0;
    this.id = randomId();
  }
  add(data: Buffer): Pointer {
    check(data.length <= BLOCK);
    if (this.used + data.length > SEGMENT) this.flush();
    const p = { segment: this.id, offset: this.used, length: data.length, digest: digest(data) };
    this.blocks.push(data);
    this.used += data.length;
    this.count(p.segment, 1);
    this.written += data.length;
    check(this.written <= SESSION_LIMIT, "resource");
    return p;
  }
}

interface Branch extends Pointer {
  table: Table; level: number; first: bigint; last: bigint; low: bigint; high: bigint;
  count: number; totals: Totals;
}
function writeBranch(b: Buffer, at: number, child: Branch) {
  writePointer(b, at, child);
  b.writeUInt32LE(KINDS.indexOf(child.table), at + 64);
  b.writeUInt32LE(child.level, at + 68);
  [child.first, child.last, child.low, child.high].forEach((n, i) => { b.writeBigUInt64LE(n, at + 72 + i * 8); });
  [child.count, ...child.totals].forEach((v, i) => { put(b, at + 104 + i * 8, v); });
}
function readBranch(b: Buffer, at: number): Branch {
  const table = KINDS[b.readUInt32LE(at + 64)], level = b.readUInt32LE(at + 68);
  const first = b.readBigUInt64LE(at + 72), last = b.readBigUInt64LE(at + 80);
  const low = b.readBigUInt64LE(at + 88), high = b.readBigUInt64LE(at + 96);
  const count = get(b, at + 104), totals = readTotals(b, at + 112);
  check(table && level <= 8 && count > 0 && (first < last || (first === last && low <= high)));
  if (table === "rows" || table === "turns") check(last - first + 1n === BigInt(count));
  check(totals[0] === (table === "turns" ? count : 0));
  return { ...readPointer(b, at), table, level, first, last, low, high, count, totals };
}

function header(kind: number, level: number, count: number, width: number) {
  const b = Buffer.alloc(HEADER + count * width);
  b.writeUInt16LE(kind, 0);
  b.writeUInt16LE(level, 2);
  put(b, 8, count);
  put(b, 16, b.length);
  return b;
}
function counts(b: Buffer, kind: number, level: number, width: number) {
  const count = get(b, 8);
  check(b.readUInt16LE(0) === kind && b.readUInt16LE(2) === level && b.readUInt32LE(4) === 0 &&
    get(b, 16) === b.length && HEADER + count * width === b.length);
  return count;
}
function hasTie(table: Table) {
  return table === "ids" || table === "tools" || table === "schedules" || table === "claims" || table === "navigation";
}
function tie(table: Table, b: Buffer) {
  return hasTie(table) ? b.readBigUInt64LE(8) : 0n;
}
// A fingerprint may use all 64 bits, so compare unsigned words high first.
export function compareKey(a: Buffer, b: Buffer, left: number, right = left) {
  return Math.sign(a.readUInt32LE(left + 4) - b.readUInt32LE(right + 4)
    || a.readUInt32LE(left) - b.readUInt32LE(right));
}
export function order(table: Table, a: Buffer, b: Buffer) {
  return compareKey(a, b, 0) || (hasTie(table) ? compareKey(a, b, 8) : 0);
}
function combine(children: Branch[]) {
  const first = children[0], last = children[children.length - 1];
  let count = 0;
  const totals: Totals = [0, 0, 0, 0, 0];
  const seen = new Set<string>();
  for (const [i, c] of children.entries()) {
    const previous = children[i - 1];
    const key = `${c.segment}:${c.offset}`;
    check(!seen.has(key) && c.table === first.table && c.level === first.level &&
      (!previous || previous.last < c.first || (previous.last === c.first && previous.high < c.low)));
    seen.add(key);
    count = safe(count + c.count);
    for (let j = 0; j < 5; j++) totals[j] = safe(totals[j] + c.totals[j]);
  }
  return { table: first.table, level: first.level + 1, count, totals,
    first: first.first, last: last.last, low: first.low, high: last.high };
}
function summary(table: Table, data: Buffer[]) {
  const first = data[0], last = data[data.length - 1];
  const totals: Totals = [0, 0, 0, 0, 0];
  for (let i = 0; i < data.length; i++) {
    if (i) check(order(table, data[i - 1], data[i]) < 0);
    if (table === "turns") {
      totals[0]++;
      for (let j = 1; j <= 4; j++) totals[j] = safe(totals[j] + get(data[i], 16 + j * 8));
    }
  }
  return { table, level: 0, count: data.length, first: first.readBigUInt64LE(), last: last.readBigUInt64LE(),
    low: tie(table, first), high: tie(table, last), totals };
}

export class Directory {
  readonly trees = new Map<Table, Branch>();
  private cache = new Map<string, Buffer>();
  private decoded = new WeakMap<Buffer, Buffer[]>();
  bytes = 0;
  visits = 0;
  readonly generation: string;
  constructor(private readonly dir: string, root: IndexRoot | Pick<IndexRoot, "generation">, private readonly cacheBlocks = 64) {
    this.generation = root.generation;
    if (!("manifest" in root)) return;
    const b = this.load(root.manifest);
    const count = counts(b, MANIFEST, 0, CHILD);
    for (let i = 0; i < count; i++) {
      const c = readBranch(b, HEADER + i * CHILD);
      check(!this.trees.has(c.table));
      this.trees.set(c.table, c);
    }
    const turns = this.trees.get("turns");
    check((this.trees.get("rows")?.count ?? 0) === root.rows && (this.trees.get("ids")?.count ?? 0) === root.rows
      && root.totals.every((v, i) => (turns?.totals[i] ?? 0) === v));
  }
  load(p: Pointer) {
    const key = `${p.segment}:${p.offset}:${p.digest}`;
    let b = this.cache.get(key);
    if (!b) {
      b = readAt(join(this.dir, segmentName(this.generation, p.segment)), p.offset, p.length);
      this.bytes += b.length;
      check(digest(b) === p.digest);
      if (this.cache.size >= this.cacheBlocks) this.cache.delete(this.cache.keys().next().value ?? "");
      this.cache.set(key, b);
    }
    check(p.length === b.length);
    return b;
  }
  children(c: Branch): Branch[] {
    this.visits++;
    const b = this.load(c);
    const n = counts(b, KINDS.indexOf(c.table), c.level, CHILD);
    check(n > 0 && c.level > 0);
    const children = Array.from({ length: n }, (_, i) => readBranch(b, HEADER + i * CHILD));
    this.verify(c, combine(children));
    return children;
  }
  private verify(c: Branch, actual: Omit<Branch, keyof Pointer>) {
    check(c.level === actual.level && c.table === actual.table && c.count === actual.count
      && c.first === actual.first && c.last === actual.last && c.low === actual.low && c.high === actual.high
      && c.totals.every((v, i) => v === actual.totals[i]));
  }
  leaf(c: Branch) {
    this.visits++;
    const b = this.load(c);
    const cached = this.decoded.get(b);
    if (cached) return cached;
    const width = TABLES[c.table];
    const n = counts(b, KINDS.indexOf(c.table), 0, width);
    check(n > 0);
    const rows = Array.from({ length: n }, (_, i) => b.subarray(HEADER + i * width, HEADER + (i + 1) * width));
    this.verify(c, summary(c.table, rows));
    this.decoded.set(b, rows);
    return rows;
  }
  *range(table: Table, from: number | bigint, to = from, c = this.trees.get(table)): Generator<Buffer> {
    if (!c || c.last < from || c.first > to) return;
    if (c.level) {
      for (const child of this.children(c)) yield* this.range(table, from, to, child);
    } else {
      const rows = this.leaf(c);
      let low = 0, high = rows.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (rows[mid].readBigUInt64LE() < from) low = mid + 1;
        else high = mid;
      }
      for (; low < rows.length && rows[low].readBigUInt64LE() <= to; low++) yield rows[low];
    }
  }
  at(table: Table, position: number) {
    const row = this.range(table, position).next().value;
    check(row);
    return row;
  }
  *segments(c?: Branch): Generator<string> {
    if (!c) {
      for (const root of this.trees.values()) yield* this.segments(root);
    } else {
      yield segmentName(this.generation, c.segment);
      if (c.level) for (const child of this.children(c)) yield* this.segments(child);
      else this.visits++;
    }
  }
}

export class TreeWriter {
  private pending: Buffer[] = [];
  private leaves: Branch[] = [];
  private width: number;
  constructor(private table: Table, private sink: Segments) {
    this.width = TABLES[table];
  }
  push(row: Buffer) {
    check(row.length === this.width);
    if (HEADER + (this.pending.length + 1) * this.width > BLOCK) this.flush();
    this.pending.push(row);
  }
  private flush() {
    if (!this.pending.length) return;
    const b = header(KINDS.indexOf(this.table), 0, this.pending.length, this.width);
    this.pending.forEach((row, i) => { row.copy(b, HEADER + i * this.width); });
    this.leaves.push({ ...summary(this.table, this.pending), ...this.sink.add(b) });
    this.pending = [];
  }
  private parents(nodes: Branch[]) {
    const size = Math.floor((BLOCK - HEADER) / CHILD);
    const parents: Branch[] = [];
    for (let i = 0; i < nodes.length; i += size) {
      const children = nodes.slice(i, i + size);
      const meta = combine(children);
      const b = header(KINDS.indexOf(this.table), meta.level, children.length, CHILD);
      children.forEach((child, j) => { writeBranch(b, HEADER + j * CHILD, child); });
      parents.push({ ...meta, ...this.sink.add(b) });
    }
    return parents;
  }
  finish(dir: Directory) {
    this.flush();
    while (this.leaves.length > 1) this.leaves = this.parents(this.leaves);
    if (this.leaves.length) dir.trees.set(this.table, this.leaves[0]);
    else dir.trees.delete(this.table);
  }
  // Reuse all untouched subtrees. A dropped posting is identified by its complete ordered key.
  *patch(dir: Directory, inserts: Buffer[], drops: Buffer[], pause: () => boolean, truncate?: number) {
    const table = this.table;
    const changes = [...inserts, ...drops].sort((a, b) => order(table, a, b));
    const dropped = new Set(drops);
    const writer = this;
    function* edit(node: Branch, updates: Buffer[]): Generator<void, Branch[]> {
      if (!updates.length && (truncate === undefined || node.last < truncate)) return [node];
      writer.sink.retire(node);
      // Leave descendants of a wholesale cut conservatively counted until
      // reconstruction. Never descend into a discarded subtree to reclaim it.
      if (!updates.length && truncate !== undefined && node.first >= truncate) return [];
      if (node.level) {
        const children = dir.children(node);
        let pos = 0;
        const next: Branch[] = [];
        for (const [i, child] of children.entries()) {
          const start = pos;
          while (pos < updates.length) {
            const row = updates[pos], key = row.readBigUInt64LE();
            if (i < children.length - 1 && (key > child.last || (key === child.last && tie(table, row) > child.high))) break;
            pos++;
          }
          const edited = yield* edit(child, updates.slice(start, pos));
          next.push(...edited);
          if (pause()) yield;
        }
        return writer.parents(next);
      }
      const data = dir.leaf(node).filter(row => truncate === undefined || row.readBigUInt64LE() < truncate);
      const replacement = new TreeWriter(table, writer.sink);
      let pos = 0;
      for (const row of updates) {
        while (pos < data.length && order(table, data[pos], row) < 0) replacement.push(data[pos++]);
        if (pos < data.length && !order(table, data[pos], row)) pos++;
        if (!dropped.has(row)) replacement.push(row);
        if (pause()) yield;
      }
      for (; pos < data.length; pos++) replacement.push(data[pos]);
      replacement.flush();
      return replacement.leaves;
    }
    const root = dir.trees.get(table);
    if (root) this.leaves = yield* edit(root, changes);
    else for (const row of changes) {
      if (!dropped.has(row)) this.push(row);
      if (pause()) yield;
    }
    if (pause()) yield;
    this.finish(dir);
  }
}

export function manifest(dir: Directory, sink: Segments) {
  const b = header(MANIFEST, 0, dir.trees.size, CHILD);
  [...dir.trees.values()].forEach((child, i) => { writeBranch(b, HEADER + i * CHILD, child); });
  return sink.add(b);
}
