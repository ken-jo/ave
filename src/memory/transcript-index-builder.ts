import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { isRecord } from "../shared/is-record.js";
import { reportedTab, startsTurn, TranscriptProjection } from "../shared/transcript-projection.js";
import type { PhysicalSpan } from "./session-jsonl.js";
import { derivedRowId, legacyRowId, normalizeCapture } from "./session-repository.js";
import { hasTranscriptUser, messageId, scanCheckpointSteps, scanSessionSteps, type ScanOwners } from "./session-scan.js";
import { ToolOutputArtifactStore } from "./tool-output-artifact-store.js";
import { RangeReader, ROW_FLAGS, toolIds, type TranscriptSource } from "./transcript-cursor.js";
import {
  BLOCK, check, digest, Directory, fingerprint, get, type IndexRoot, manifest, order, put, randomId, readAt,
  Segments, type Table, TABLES, TranscriptIndexError, TreeWriter,
} from "./transcript-index-format.js";

export interface BuildJob {
  source: TranscriptSource;
  dir: string;
  root: Pick<IndexRoot, "sources" | "policy" | "key" | "checkpoint">;
  previous?: IndexRoot;
  receipts: { start: number; end: number; hash: string; newTurn: boolean }[];
}
export interface BuildStats {
  fullScans: number; sourceBytes: number; indexBytes: number; written: number; idValidationMs: number;
  ranges: [number, number][]; spills: number; treeVisits: number; reclaimVisits: number;
}
export function emptyStats(): BuildStats {
  return { fullScans: 0, sourceBytes: 0, indexBytes: 0, written: 0, idValidationMs: 0, ranges: [], spills: 0, treeVisits: 0, reclaimVisits: 0 };
}

function record(table: Table, ...values: number[]) {
  const b = Buffer.alloc(TABLES[table]);
  values.forEach((v, i) => { put(b, i * 8, v); });
  return b;
}
function posting(table: "tools" | "ids" | "claims" | "navigation", id: string, index: number) {
  const b = record(table, 0, index);
  b.writeBigUInt64LE(fingerprint(id));
  return b;
}

// The scanner already validated the row. Record only byte positions of direct members,
// never a copy of the body, tool id or private review text. Last duplicate key wins.
function resultFields(bytes: Buffer) {
  const fields = record("resultFields", 0);
  function object(start: number, visit: (key: string, value: number) => void) {
    if (bytes[start] !== 123) return;
    let depth = 1;
    for (let i = start + 1; i < bytes.length && depth; i++) {
      const c = bytes[i];
      if (c === 123 || c === 91) depth++;
      if (c === 125 || c === 93) depth--;
      if (c !== 34) continue;
      const end = stringEnd(i);
      if (depth === 1 && end - i <= 128) {
        const colon = next(end);
        if (bytes[colon] === 58) visit(JSON.parse(bytes.toString("utf8", i, end)), next(colon + 1));
      }
      i = end - 1;
    }
  }
  function next(i: number) {
    while (bytes[i] <= 32) i++;
    return i;
  }
  function stringEnd(i: number) {
    while (++i < bytes.length) {
      if (bytes[i] === 92) i++;
      else if (bytes[i] === 34) return i + 1;
    }
    throw new TranscriptIndexError("corrupt");
  }
  function save(offset: number, start: number) {
    fields.writeUInt32LE(start, offset);
    fields.writeUInt32LE(bytes[start] === 34 ? stringEnd(start) : start, offset + 4);
  }
  let meta = -1, review = -1;
  object(next(0), (key, start) => {
    if (key === "toolUseId") save(8, start);
    if (key === "meta") meta = start;
  });
  object(meta, (key, start) => { if (key === "permissionReview") review = start; });
  object(review, (key, start) => {
    if (key === "status") save(16, start);
    if (key === "verdictLevel") save(24, start);
    if (key === "reason") save(32, start);
  });
  return fields;
}

// Exact UTF-16 keys stay in worker memory. Runs written to disk contain only hash/position pairs.
class Owners implements ScanOwners {
  private offsets = new Uint32Array(2048);
  private data = Buffer.allocUnsafe(65536);
  private used = 1;
  private size = 0;
  constructor(private prefix: (id: string) => number | undefined) {}
  private slot(id: string) {
    let key = 2166136261;
    for (let i = 0; i < id.length; i++) key = Math.imul(key ^ id.charCodeAt(i), 16777619);
    let slot = key & (this.offsets.length - 1);
    while (this.offsets[slot]) {
      const at = this.offsets[slot];
      if (this.data.readUInt32LE(at) === id.length &&
        this.data.toString("utf16le", at + 8, at + 8 + id.length * 2) === id) break;
      slot = (slot + 1) & (this.offsets.length - 1);
    }
    return slot;
  }
  get(id: string) {
    const at = this.offsets[this.slot(id)];
    return at ? this.data.readUInt32LE(at + 4) : this.prefix(id);
  }
  has(id: string) { return this.get(id) !== undefined; }
  add(id: string, index: number) {
    if (++this.size * 4 > this.offsets.length * 3) {
      const old = this.offsets;
      this.offsets = new Uint32Array(old.length * 2);
      for (const at of old) {
        if (!at) continue;
        const key = this.data.toString("utf16le", at + 8, at + 8 + 2 * this.data.readUInt32LE(at));
        this.offsets[this.slot(key)] = at;
      }
    }
    const next = this.used + 8 + 2 * id.length;
    check(next <= 32 * 1024 * 1024 && index <= 0xffffffff, "resource");
    if (next > this.data.length) {
      const data = Buffer.allocUnsafe(Math.max(next, this.data.length * 2));
      this.data.copy(data, 0, 0, this.used);
      this.data = data;
    }
    this.offsets[this.slot(id)] = this.used;
    this.data.writeUInt32LE(id.length, this.used);
    this.data.writeUInt32LE(index, this.used + 4);
    this.data.write(id, this.used + 8, "utf16le");
    this.used = next;
  }
  close() {
    this.data = Buffer.alloc(0);
    this.offsets = new Uint32Array();
  }
}

class Runs {
  private static readonly capacity = 2 * 1024 * 1024;
  private runs: Directory[] = [];
  private bytes = Buffer.alloc(0);
  private used = 0;
  constructor(private table: "ids" | "tools" | "claims" | "navigation", private path: string, private scratch: Segments) {}
  add(b: Buffer) {
    // Most sessions need only a few KiB of postings. Grow once without
    // changing the spill boundary or order of a full run.
    if (!this.bytes.length) this.bytes = Buffer.allocUnsafe(32 * 1024);
    if (this.used === this.bytes.length && this.used < Runs.capacity) {
      const expanded = Buffer.allocUnsafe(Runs.capacity);
      this.bytes.copy(expanded);
      this.bytes = expanded;
    }
    if (this.used === Runs.capacity) {
      // The merge streams each run once. Retain just its current block instead of
      // multiplying the random-access cache and decoded rows by the run count.
      const run = new Directory(this.path, this.scratch, 1);
      const out = new TreeWriter(this.table, this.scratch);
      for (const item of this.sorted()) out.push(item);
      out.finish(run);
      this.runs.push(run);
      this.used = 0;
    }
    b.copy(this.bytes, this.used);
    this.used += b.length;
  }
  private *sorted() {
    const width = TABLES[this.table];
    const indices = new Uint32Array(this.used / width);
    for (let i = 0; i < indices.length; i++) indices[i] = i * width;
    // Equal fingerprints retain normalized ordinal order.
    indices.sort((a, b) => this.bytes.readUInt32LE(a + 4) - this.bytes.readUInt32LE(b + 4)
      || this.bytes.readUInt32LE(a) - this.bytes.readUInt32LE(b));
    for (const i of indices) yield this.bytes.subarray(i, i + width);
  }
  *finish(tree: TreeWriter, pause: () => boolean) {
    const inputs = this.runs.map(run => run.range(this.table, 0, 0xffffffffffffffffn));
    const streams = [...inputs, this.sorted()];
    const heads = streams.map(stream => stream.next().value);
    for (;;) {
      let best = -1;
      let selected: Buffer | undefined;
      for (let i = 0; i < heads.length; i++) {
        const head = heads[i];
        if (head && (!selected || order(this.table, head, selected) < 0)) {
          best = i;
          selected = head;
        }
      }
      if (!selected) break;
      tree.push(selected);
      if (pause()) yield;
      heads[best] = streams[best].next().value;
    }
    return this.runs.length;
  }
}

class RebuildError extends Error {}

interface SegmentOutput {
  save(name: string, blocks: Buffer[], length: number, scratch: boolean): Promise<void>;
  drain(): Promise<void>;
}

// Keep the hot loops synchronous. Only a completed segment or a read-after-write
// dependency crosses an asynchronous boundary. Throw failures back through the
// generator so open scan descriptors and ownership tables close before exit.
class Staging {
  pending?: Parameters<SegmentOutput["save"]>;
  pause = () => this.pending !== undefined;
  save(...segment: Parameters<SegmentOutput["save"]>) {
    check(!this.pending, "resource");
    this.pending = segment;
  }
}

export async function buildIndex(job: BuildJob, output: SegmentOutput,
  progress: (bytes: number) => void) {
  const stats = emptyStats();
  async function run(previous?: IndexRoot) {
    const staging = new Staging();
    const steps = construct(job, staging, progress, stats, previous);
    for (let step = steps.next(); ; step = steps.next()) {
      if (step.done) return step.value;
      try {
        if (staging.pending) {
          await output.save(...staging.pending);
          staging.pending = undefined;
        }
        if (step.value === "drain") await output.drain();
      } catch (error) {
        steps.throw(error);
        throw error;
      }
    }
  }
  try {
    if (job.previous) return await run(job.previous);
  } catch (error) {
    if (!(error instanceof RebuildError || (error instanceof TranscriptIndexError && error.code === "corrupt"))) throw error;
  }
  return run();
}

function* construct(job: BuildJob, output: Staging,
  progress: (bytes: number) => void, stats: BuildStats, previous?: IndexRoot) {
  const { source, root } = job;
  const current = root.sources[0];
  check(current);
  const dir = new Directory(job.dir, previous ?? { generation: randomId() });
  const { pause } = output;
  const sink = new Segments(dir.generation, (name, blocks, length) => output.save(name, blocks, length, false));
  const scratch = new Segments(randomId(), (name, blocks, length) => output.save(name, blocks, length, true));
  const tables = Object.keys(TABLES) as Table[];
  const trees = Object.fromEntries(tables.map(name => [name, new TreeWriter(name, sink)]));
  const runs = { navigation: new Runs("navigation", job.dir, scratch), claims: new Runs("claims", job.dir, scratch), ids: new Runs("ids", job.dir, scratch), tools: new Runs("tools", job.dir, scratch) };
  const inserts = Object.fromEntries(tables.map(name => [name, [] as Buffer[]]));
  const drops = { navigation: [] as Buffer[], claims: [] as Buffer[], ids: [] as Buffer[], tools: [] as Buffer[] };
  const push = (table: Table, row: Buffer) => {
    if (previous) {
      const batch = inserts[table];
      if (batch.length >= 65536) throw new RebuildError();
      batch.push(row);
    } else if (table === "ids" || table === "tools" || table === "claims" || table === "navigation") runs[table].add(row);
    else trees[table].push(row);
  };
  const account = (start: number, end: number) => {
    stats.sourceBytes += end - start;
    const last = stats.ranges.at(-1);
    if (last && last[1] === start) last[1] = end;
    else stats.ranges.push([start, end]);
  };
  const onChunk = (start: number, end: number) => {
    account(start, end);
    progress(end);
    if (start === 0) stats.fullScans++;
  };
  const store = new ToolOutputArtifactStore(dirname(source.path));
  const normalize = (row: unknown) => normalizeCapture(store, source.sessionId, row);
  let offset = 0, first = 0, rank = 0, line = 0;
  let checkpointTime: number | undefined;
  let priorAnswer = false;
  let lastDated = NaN;
  let prior: RangeReader | undefined;
  if (previous) {
    if (previous.recovered || source.journal || !previous.rows) throw new RebuildError();
    for (const receipt of job.receipts) {
      const h = createHash("sha256");
      for (let pos = receipt.start; pos < receipt.end;) {
        const n = Math.min(1024 * 1024, receipt.end - pos);
        h.update(readAt(source.path, pos, n, current));
        account(pos, pos + n);
        pos += n;
      }
      check(h.digest("hex") === receipt.hash, "stale");
    }
    const last = dir.at("turns", previous.totals[0] - 1);
    rank = get(last, 0);
    first = get(last, 8);
    offset = previous.frontier;
    line = get(last, 64);
    if (last[80]) checkpointTime = last.readDoubleLE(72);
    priorAnswer = !!last[81];
    lastDated = last.readDoubleLE(88);
    const old = previous.sources[0];
    check(old);
    if (job.receipts[0]?.newTurn && old.complete === old.size && last[83] && !last[84]) {
      rank++;
      first = previous.rows;
      offset = old.size;
      line = previous.lines;
      priorAnswer = !!last[82];
      lastDated = last.readDoubleLE(96);
    }
    if (previous.rows - first > 65536) throw new RebuildError();
    prior = new RangeReader(dir, { ...previous, sources: root.sources }, source, normalize, account);
    // A final partial block changed length. Authenticate the prefix against the prior digest.
    if (old.size % BLOCK) {
      const start = old.size - old.size % BLOCK;
      const bytes = readAt(source.path, start, old.size - start, current);
      account(start, old.size);
      check(digest(bytes) === dir.at("blocks", start / BLOCK).toString("hex", 8), "stale");
      prior.seed(start, bytes);
    }
    for (const b of dir.range("rows", first, previous.rows - 1)) {
      const message = prior.message(b), index = get(b, 0);
      const id = messageId(message);
      check(id);
      drops.ids.push(posting("ids", id, index));
      const tab = reportedTab(message);
      if (tab) drops.navigation.push(posting("navigation", tab.tab, index));
      if (b.readUInt32LE(64) & ROW_FLAGS.synthetic) {
        const durable = messageId(prior.message(b, true));
        if (durable) drops.claims.push(posting("claims", durable, index));
      }
      for (const id of new Set(toolIds(message))) drops.tools.push(posting("tools", id, index));
    }
  }
  const restartRank = rank;
  const owners = new Owners(id => {
    if (!prior) return;
    for (const candidate of dir.range("ids", fingerprint(id))) {
      const index = get(candidate, 8);
      if (index >= first) continue;
      const b = dir.at("rows", index);
      if (messageId(prior.message(b)) !== id) continue;
      if (b.readUInt32LE(64) & ROW_FLAGS.synthetic) throw new RebuildError();
      return index;
    }
  });
  const projection = new TranscriptProjection(checkpointTime, priorAnswer, id => {
    let group: number | undefined;
    let order: number | undefined;
    let reviewed = false;
    if (prior) for (const link of prior.postings(id)) {
      if (link.ordinal >= first) continue;
      group = link.group;
      order = link.order;
      reviewed ||= link.review;
    }
    return { group, order, reviewed };
  });
  let checkpointSpan: PhysicalSpan | undefined, checkpointUser: unknown;
  if (!previous && source.checkpoint && root.sources[3] && !hasTranscriptUser(source.path, onChunk)) {
    checkpointUser = yield* scanCheckpointSteps(source.checkpoint, source.sessionId, {
      onUser(span) { checkpointSpan = span; },
      onChunk(start, end) { account(start, end); progress(end); },
      onBlock(start, bytes) {
        const b = record("checkpoints", start / BLOCK);
        bytes.copy(b, 8);
        push("checkpoints", b);
      },
    }, pause);
  }
  let turn: Buffer | undefined;
  const finishTurn = (end: number) => {
    if (!turn) return;
    put(turn, 16, end);
    turn[82] = Number(projection.previousAnswer);
    turn.writeDoubleLE(lastDated, 96);
    push("turns", turn);
    rank++;
  };
  const schedules: { span: Pick<PhysicalSpan, "line" | "start" | "end">; time: number }[] = [];
  if (previous) {
    for (const row of dir.range("schedules", first, previous.rows)) {
      schedules.push({ span: { line: get(row, 8), start: get(row, 16), end: get(row, 24) }, time: row.readDoubleLE(32) });
    }
  }
  let nextSchedule = 0;
  function mergeSchedules(index: number, time: number) {
    while (nextSchedule < schedules.length && schedules[nextSchedule].time < time) {
      const { span, time: recorded } = schedules[nextSchedule++];
      const b = record("schedules", index, span.line, span.start, span.end);
      b.writeDoubleLE(recorded, 32);
      push("schedules", b);
    }
  }
  let lines = line;
  // A tool batch may be reordered before it gets logical indices. Keep the 40-byte
  // field record with its physical span, never the borrowed scan buffer.
  const fieldsBySpan = new WeakMap<PhysicalSpan, Buffer>();
  const scan = yield* scanSessionSteps({
    path: source.path, sessionId: source.sessionId, journal: source.journal, recoveryText: source.recoveryText,
    checkpointSpan, checkpointUser, owners, offset, firstIndex: first,
    deriveId: seed => derivedRowId(source.sessionId, seed),
    legacyId: (index, taken) => legacyRowId(source.sessionId, index, taken),
    normalizeCapture: normalize,
    hooks: {
      firstLine: line, onChunk,
      onRecordBytes(row, span, chunk, start) {
        const length = span.end - span.start;
        if (length > BLOCK && isRecord(row) && row.role === "tool_result") {
          fieldsBySpan.set(span, resultFields(chunk.subarray(start, start + length)));
        }
      },
      onBlock(start, bytes) {
        const block = Math.floor(start / BLOCK), base = block * BLOCK;
        const b = record("blocks", block);
        if (base === start) bytes.copy(b, 8);
        else {
          const end = Math.min(base + BLOCK, current.size);
          account(base, end);
          b.write(digest(readAt(source.path, base, end - base, current)), 8, "hex");
        }
        push("blocks", b);
      },
      onSkipped(span, malformed) {
        lines = span.line + 1;
        push("skipped", record("skipped", span.start, span.end, span.line, Number(malformed),
          Number(span.lf) + 2 * Number(span.cr)));
      },
      onScheduleRow(schedule, span) {
        lines = span.line + 1;
        if (previous) return;
        check(schedules.length < 65536, "resource");
        schedules.push({ span, time: schedule.recordedAt });
      },
    },
  }, { onMessage() {} }, {
      pause,
      *row(message, index, span, collision, displaced) {
        check(isRecord(message));
        const id = messageId(message);
        check(id);
        const meta = isRecord(message.meta) ? message.meta : {};
        if (span.source === "transcript") lines = Math.max(lines, span.line + 1);
        if (turn && startsTurn(message) && turn[83]) {
          finishTurn(index);
          if (pause()) yield;
          turn = undefined;
        }
        if (!turn) {
          turn = record("turns", rank, index);
          put(turn, 56, span.start);
          put(turn, 64, span.line);
          if (projection.checkpointTime !== undefined) {
            turn.writeDoubleLE(projection.checkpointTime, 72);
            turn[80] = 1;
          }
          turn[81] = Number(projection.previousAnswer);
          turn.writeDoubleLE(lastDated, 88);
        }
        let seen: Set<string> | undefined;
        const fold = yield* projection.foldSteps(message, index, link => {
          if (link.call) {
            seen ??= new Set();
            if (seen.has(link.id)) return;
            seen.add(link.id);
          }
          const b = posting("tools", link.id, index);
          put(b, 16, link.group);
          b.writeUInt32LE(link.order, 24);
          b[28] = Number(link.review);
          b[29] = Number(link.call);
          push("tools", b);
        }, pause);
        if (pause()) yield;
        const user = fold.start && !fold.imported;
        if ((user || fold.answer) && typeof meta.createdAt === "number" && Number.isFinite(meta.createdAt)) {
          lastDated = meta.createdAt;
        }
        const tab = reportedTab(message);
        if (tab) {
          const candidate = posting("navigation", tab.tab, index);
          candidate.writeDoubleLE(lastDated, 16);
          candidate[24] = Number(tab.resets);
          push("navigation", candidate);
          if (pause()) yield;
        }
        if (fold.start) turn[83] = 1;
        if (fold.checkpoint) turn[84] = 1;
        if (fold.entries) put(turn, 24, get(turn, 24) + fold.entries);
        if (user || fold.answer) put(turn, 32, get(turn, 32) + 1);
        if (user) put(turn, 40, get(turn, 40) + 1);
        if (fold.answer) put(turn, 48, get(turn, 48) + 1);
        const row = record("rows", index, span.start, span.end, span.line, rank, 0,
          fold.group === undefined ? 0 : fold.group + 1, fold.order);
        const owner = posting("ids", id, index);
        owner.copy(row, 40, 0, 8);
        const flags = ROW_FLAGS;
        row.writeUInt32LE((span.source === "journal" ? flags.journal | (span.committed ? flags.committed : 0)
          : (span.source === "checkpoint" ? flags.checkpoint : 0) | (span.lf ? flags.lf : 0) | (span.cr ? flags.cr : 0))
          | (collision !== undefined ? flags.synthetic : 0) | (fold.answer ? flags.answer : 0)
          | (fold.start ? flags.start : 0) | (fold.steering ? flags.steering : 0) | (fold.imported ? flags.imported : 0)
          | (fold.checkpoint ? flags.divider : 0) | (message.role === "assistant" ? flags.assistant : 0)
          | (message.role === "tool_result" ? flags.result : 0) | (meta.outputArtifact ? flags.capture : 0)
          // A fragment can start mid-turn. Keep its absolute display position recoverable.
          | (fold.entries << 16), 64);
        row.writeUInt32LE(collision ?? 0, 68);
        const time = message.role === "tool_result" ? NaN : meta.requestOnly === true ? Infinity
          : typeof meta.createdAt === "number" ? meta.createdAt : NaN;
        row.writeDoubleLE(time, 72);
        if (message.role === "tool_result" && span.source === "transcript" && span.end - span.start > BLOCK) {
          const fields = fieldsBySpan.get(span);
          check(fields);
          put(fields, 0, index);
          push("resultFields", fields);
        }
        push("rows", row);
        if (pause()) yield;
        push("ids", owner);
        if (pause()) yield;
        if (displaced) push("claims", posting("claims", displaced, index));
        if (pause()) yield;
      },
  });
  finishTurn(scan.messageCount);
  if (pause()) yield;
  scratch.flush();
  if (scratch.written) yield "drain"; // Run merging reads the scratch files back.
  const truncate = { rows: first, resultFields: first, turns: restartRank,
    blocks: Math.floor(offset / BLOCK), skipped: offset, schedules: first };
  for (const table of tables) {
    const tree = trees[table];
    if (table === "schedules" && schedules.length) {
      // Schedules are physically independent of message timestamps. Merge after normalization,
      // including a schedule appended after a later-dated message and ties in stored order.
      sink.flush();
      yield "drain";
      for (const row of dir.range("rows", first, scan.messageCount - 1)) {
        mergeSchedules(get(row, 0), row.readDoubleLE(72));
        if (nextSchedule === schedules.length) break;
      }
      mergeSchedules(scan.messageCount, Infinity);
      if (pause()) yield;
    }
    if (previous) {
      yield* tree.patch(dir, inserts[table], table === "ids" || table === "tools" || table === "claims" || table === "navigation" ? drops[table] : [], pause,
        table in truncate ? truncate[table as keyof typeof truncate] : undefined);
    } else {
      if (table === "ids" || table === "tools" || table === "claims" || table === "navigation") stats.spills += yield* runs[table].finish(tree, pause);
      tree.finish(dir);
    }
    if (pause()) yield;
  }
  if (previous) sink.retire(previous.manifest);
  const pointer = manifest(dir, sink);
  if (pause()) yield;
  sink.flush();
  if (pause()) yield;
  current.complete = current.provisional = scan.lastCompleteOffset;
  const built: IndexRoot = {
    ...root, manifest: pointer, rows: scan.messageCount, lines, recovered: !!checkpointUser || !!source.journal,
    generation: dir.generation, commit: (previous?.commit ?? 0) + 1,
    frontier: Math.min(turn ? get(turn, 56) : 0, current.complete),
    totals: dir.trees.get("turns")?.totals ?? [0, 0, 0, 0, 0],
  };
  stats.written = sink.written;
  stats.indexBytes = dir.bytes;
  stats.treeVisits = dir.visits;
  return { root: built, stats, references: sink.references };
}
