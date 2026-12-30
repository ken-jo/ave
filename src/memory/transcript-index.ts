import { createHash } from "node:crypto";
import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import lockfile from "proper-lockfile";
import { syncDirectorySync } from "../lib/atomic-file.js";
import { withFileLock } from "../lib/with-file-lock.js";
import { getRuntimePaths } from "../main/runtime-paths.js";
import { openFeatureNamespace, replaceNamespaceFile, writeNewNamespaceFile, type FeatureNamespaceHandle } from "../main/storage/feature-namespace.js";
import { isPiiRedactionEnabled } from "../shared/dlp.js";
import { isRecord } from "../shared/is-record.js";
import { startsTurn } from "../shared/transcript-projection.js";
import { isValidSessionId } from "../shared/session-id.js";
import type { SessionRepository } from "./session-repository.js";
import { appendObservers } from "./session-turn-journal.js";
import { Cursors, RangeReader, type CursorRequest, type LocateTarget, type TranscriptSource } from "./transcript-cursor.js";
import { emptyStats, type BuildJob, type BuildStats } from "./transcript-index-builder.js";
import { SegmentHandoff } from "./transcript-index-handoff.js";
import {
  check, digest, Directory, encodeRoot, type IndexCode, type IndexRoot, randomId, readRoot,
  ROOT_BYTES, same, segmentName, SESSION_LIMIT, sourceVersion, TranscriptIndexError, verifyWrittenSegment, version,
} from "./transcript-index-format.js";

export interface TranscriptScope {
  repository: SessionRepository;
  sessionId: string;
  profile?: string;
  recipient?: string;
  family?: string;
  lineage?: string;
  /** Host admission and display policy revisions are sampled again at publication and reads. */
  epochs?: () => readonly string[];
  /** Applies only when this scope publishes a new resident. */
  _residentLimitForTest?: number;
}
export interface Snapshot {
  readonly generation: string; readonly commit: number; readonly turns: number; readonly rows: number;
  readonly stats: Readonly<BuildStats>;
}
interface Resident {
  references: Map<string, number>;
  extension?: IndexRoot["sources"][number];
  scope: TranscriptScope; source: TranscriptSource; root: IndexRoot; stamp: string; dir: string;
  stats: BuildStats; receipts: BuildJob["receipts"]; idValidationMs: number;
}
interface Pin {
  entry: Resident; cursors: Cursors; unlock: () => void;
}
const pins = new Map<Snapshot, Pin>();
const trusted = new Map<string, Resident>();
const active = new WeakMap<SessionRepository, Map<string, Flight>>();
let queue = Promise.resolve();

function tuple(...values: string[]) {
  const h = createHash("sha256");
  for (const s of values) {
    const bytes = Buffer.from(s, "utf16le");
    const size = Buffer.alloc(8);
    size.writeBigUInt64LE(BigInt(bytes.length));
    h.update(size).update(bytes);
  }
  return h.digest("hex");
}
function enabled() {
  if (process.env.AVE_TRANSCRIPT_INDEX === "1") return;
  for (const item of trusted.values()) appendObservers().delete(item.source.path);
  trusted.clear();
  for (const snapshot of pins.keys()) release(snapshot);
  throw new TranscriptIndexError("disabled");
}
function keyOf(scope: TranscriptScope, s: TranscriptSource) {
  return tuple(s.identity, scope.profile ?? "", scope.recipient ?? "", s.family, scope.family ?? "",
    s.sessionId, s.origin, scope.lineage ?? "", String(s.compactNum ?? ""));
}
function capture(scope: TranscriptScope, initial?: TranscriptSource) {
  enabled();
  const { repository, sessionId } = scope;
  check(isValidSessionId(sessionId), "scope");
  const before = initial ?? repository.transcriptSource(sessionId);
  // Only an orphan contributes rows. A live partial can change between any two reads
  // without changing durable history. Keep fencing the orphan by its exact version.
  const versions = (s: TranscriptSource) => [sourceVersion(s.path), sourceVersion(s.metaPath),
    s.live ? null : sourceVersion(s.journalPath), sourceVersion(s.checkpoint)];
  const sources = versions(before);
  check(sources[0], "unavailable");
  const source = repository.transcriptSource(sessionId);
  const key = keyOf(scope, source);
  check(keyOf(scope, before) === key && before.live === source.live &&
    versions(source).every((v, i) => same(v, sources[i])), "stale");
  const policy = tuple(source.variant, source.locale, source.recoveryText,
    String(isPiiRedactionEnabled()), ...(scope.epochs?.() ?? []));
  return { source, root: { key, sources, policy, checkpoint: source.compactNum ?? 0 } };
}
function matches(a: BuildJob["root"], b: BuildJob["root"], extension = false) {
  return a.key === b.key && a.policy === b.policy && a.checkpoint === b.checkpoint
    && a.sources.every((v, i) => (extension && !i) || same(v, b.sources[i]));
}
function admit(entry: Resident) {
  const { scope, root, dir, stamp, source } = entry;
  const latest = capture(scope, source);
  check(matches(root, latest.root), "stale");
  check(lstatSync(dir).isDirectory(), "unavailable");
  const disk = readRoot(dir);
  check(disk?.stamp === stamp && disk.root, "stale");
  return latest.source;
}
function errorFor(error: unknown) {
  if (error instanceof TranscriptIndexError || (error as Error)?.name === "AbortError") return error;
  const code = (error as NodeJS.ErrnoException)?.code;
  return new TranscriptIndexError(code === "ENOSPC" || code === "EDQUOT" ? "resource" : "unavailable");
}

function remember(entry: Resident) {
  const { source, root } = entry;
  trusted.delete(root.key);
  trusted.set(root.key, entry);
  const limit = entry.scope._residentLimitForTest ?? 64;
  while (trusted.size > limit) {
    const oldest = trusted.values().next().value;
    check(oldest);
    trusted.delete(oldest.root.key);
    appendObservers().delete(oldest.source.path);
  }
  let expected = root.sources[0];
  appendObservers().set(source.path, receipt => {
    const before = version(receipt.before), after = version(receipt.after);
    if (!same(before, expected) || before.dev !== after.dev || before.ino !== after.ino || entry.receipts.length >= 256) {
      entry.receipts.length = 0;
      appendObservers().delete(source.path);
      return;
    }
    expected = after;
    entry.receipts.push({ start: before.size, end: after.size, hash: receipt.hash,
      newTurn: isRecord(receipt.firstMessage) && startsTurn(receipt.firstMessage) });
    entry.idValidationMs += receipt.idValidationMs;
    entry.extension = after;
  });
}

// Untagged files share one group until the last untagged lease expires.
const READER_LEASE = /^p-(?:([a-f0-9]{32})-)?[a-f0-9]{32}\.lock$/;
const SEGMENT_FILE = /^s-(?:([a-f0-9]{32})-)?([a-f0-9]{32})$/;
function* readerGenerations(dir: string, entries: string[]) {
  for (const name of entries) {
    const lease = READER_LEASE.exec(name);
    if (lease && lockfile.checkSync(join(dir, name.slice(0, -5)), { realpath: false })) yield lease[1];
  }
}
function hasReaders(dir: string) {
  return !readerGenerations(dir, readdirSync(dir)).next().done;
}

const ROOT_STAGE = /^root\.[a-f0-9]{32}\.tmp$/;

// Under the store lock, the published root and live leases independently retain
// segments. A reader can still pin the published root after the lease scan.
function reclaim(dir: string, root?: IndexRoot, options: { appending?: boolean; stats?: BuildStats } = {}) {
  const entries = readdirSync(dir);
  const pinned = new Set(readerGenerations(dir, entries));
  const published = new Set<string | undefined>();
  if (root) {
    published.add(root.generation);
    // The manifest ID identifies its whole group even on disk without generation tags.
    for (const name of entries) {
      const segment = SEGMENT_FILE.exec(name);
      if (segment?.[2] === root.manifest.segment) published.add(segment[1]);
    }
  }
  const current: string[] = [];
  for (const name of entries) {
    if (ROOT_STAGE.test(name)) {
      unlinkSync(join(dir, name));
      continue;
    }
    const segment = SEGMENT_FILE.exec(name);
    if (!segment || pinned.has(segment[1])) continue;
    if (!published.has(segment[1])) unlinkSync(join(dir, name));
    else if (segment[1] === root?.generation) current.push(name);
  }
  // Appends retire individual segments through reference deltas.
  if (!root || options.appending || !current.length) return;
  const tree = new Directory(dir, root);
  const keep = new Set(tree.segments());
  keep.add(segmentName(root.generation, root.manifest.segment));
  if (options.stats) options.stats.reclaimVisits += tree.visits;
  for (const name of current) if (!keep.has(name)) unlinkSync(join(dir, name));
}

function sizes(store: string, dir: string) {
  let session = 0, total = 0;
  let hasRoot = false;
  const closed: { folder: string; modified: number; bytes: number }[] = [];
  for (const key of readdirSync(store)) {
    if (!/^[a-f0-9]{64}$/.test(key)) continue;
    const folder = join(store, key);
    check(lstatSync(folder).isDirectory(), "unavailable");
    let bytes = 0;
    const entries = readdirSync(folder);
    for (const name of entries) {
      if (name !== "root" && !ROOT_STAGE.test(name) && !SEGMENT_FILE.test(name)) continue;
      if (folder === dir && name === "root") hasRoot = true;
      const n = lstatSync(join(folder, name)).size;
      bytes += n;
    }
    total += bytes;
    if (folder === dir) session = bytes;
    else if (bytes && !hasReaders(folder)) {
      closed.push({ folder, bytes, modified: lstatSync(join(folder, "root"), { throwIfNoEntry: false })?.mtimeMs ?? 0 });
    }
  }
  return { total, session, hasRoot, closed };
}

function reserve(size: ReturnType<typeof sizes>, dir: string, written: number, replacing: boolean) {
  const session = replacing && !hasReaders(dir) ? written + ROOT_BYTES : written + size.session + (size.hasRoot ? 0 : ROOT_BYTES);
  check(session <= SESSION_LIMIT, "resource");
  let total = size.total - size.session + session;
  for (const item of size.closed.sort((a, b) => a.modified - b.modified)) {
    if (total <= 8 * SESSION_LIMIT) break;
    if (hasReaders(item.folder)) continue;
    const path = join(item.folder, "root");
    if (sourceVersion(path)) unlinkSync(path);
    reclaim(item.folder);
    total -= item.bytes;
  }
  check(total <= 8 * SESSION_LIMIT, "resource");
}

type Result = { root: IndexRoot; stats: BuildStats; references: Map<string, number> };
type Reply = { kind: "result" } & Result | { kind: "progress"; bytes: number }
  | { kind: "segment"; name: string; data: Uint8Array; scratch: boolean }
  | { kind: "error"; code: IndexCode };

async function generate(job: BuildJob, ns: FeatureNamespaceHandle, signal: AbortSignal,
  progress: (bytes: number) => void, staged: Set<string>, scratch: Set<string>, available: number) {
  const handoff = new SegmentHandoff();
  const entry = join(getRuntimePaths().mainDir, `transcript-index-worker${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`);
  const worker = new Worker(entry, { workerData: { state: handoff.state, job },
    ...(entry.endsWith(".ts") ? { execArgv: ["--import", "tsx"] } : {}),
  });
  let writing: Promise<void> | undefined;
  const exited = new Promise<void>(resolve => worker.once("exit", () => resolve()));
  const abort = () => handoff.stop();
  signal.addEventListener("abort", abort);
  try {
    return await new Promise<Result>((resolve, reject) => {
      worker.on("error", reject);
      worker.on("exit", () => reject(new TranscriptIndexError("unavailable")));
      worker.on("message", (message: Reply) => {
        try {
          signal.throwIfAborted();
          handoff.checkActive();
          enabled();
          if (message.kind === "progress") progress(message.bytes);
          if (message.kind === "error") reject(new TranscriptIndexError(message.code));
          if (message.kind === "result") resolve(message);
          if (message.kind !== "segment") return;
          const { name, data } = message;
          check(SEGMENT_FILE.test(name));
          available -= data.length;
          check(available >= 0, "resource");
          writing = writeNewNamespaceFile(ns, name, data).then(async () => {
            (message.scratch ? scratch : staged).add(name);
            await verifyWrittenSegment(join(ns.dir, name), data);
            handoff.complete();
          });
          // A failed intermediate write must wake the scanner. A final write
          // can finish after the result message, so also join it below.
          void writing.catch(reject);
        } catch (error) { reject(error); }
      });
    });
  } finally {
    signal.removeEventListener("abort", abort);
    abort();
    await exited;
    await writing;
  }
}

async function prepare(scope: TranscriptScope, signal: AbortSignal, progress: (bytes: number) => void) {
  signal.throwIfAborted();
  const initial = capture(scope);
  const path = initial.source.path;
  const underLock = <T>(work: () => Promise<T>) => withFileLock(path, work, { createTarget: false });
  const store = openFeatureNamespace("transcript-index", initial.source.root, { role: "ordinary" });
  const key = initial.root.key;
  const dir = await store.childDir(key);
  const ns = openFeatureNamespace(key, store.dir, { role: "ordinary" });
  const ticket = await underLock(async () => {
    signal.throwIfAborted();
    const current = capture(scope, initial.source);
    check(current.root.key === key, "stale");
    return { ...current, disk: readRoot(dir) };
  });
  const { source, root, disk } = ticket;
  const resident = trusted.get(key);
  let previous: IndexRoot | undefined;
  if (resident && resident.stamp === disk?.stamp && disk.root && matches(resident.root, root, true)) {
    if (same(resident.root.sources[0], root.sources[0])) {
      try {
        const tree = new Directory(dir, disk.root);
        if (disk.root.rows) {
          tree.at("turns", disk.root.totals[0] - 1);
          tree.at("rows", disk.root.rows - 1);
        }
        return { ...resident, scope, source: { ...source, journal: null }, stats: emptyStats() };
      } catch (error) {
        if (!(error instanceof TranscriptIndexError && error.code === "corrupt")) throw error;
      }
    } else if (resident.receipts.length && same(resident.extension ?? null, root.sources[0])) previous = resident.root;
  }
  const staged = new Set<string>(), scratch = new Set<string>();
  let published = false;
  const entry = await withFileLock(join(store.dir, "maintenance"), async () => {
    signal.throwIfAborted();
    check(readRoot(dir)?.stamp === disk?.stamp, "stale");
    try { reclaim(dir, disk?.root, { appending: !!previous }); } catch (error) {
      if (!(error instanceof TranscriptIndexError && error.code === "corrupt")) throw error;
    }
    const size = sizes(store.dir, dir);
    const budget = SESSION_LIMIT * 2 - size.session - ROOT_BYTES;
    try {
      const result = await generate({ dir, source, root, previous, receipts: resident?.receipts.slice() ?? [] },
        ns, signal, progress, staged, scratch, budget);
      signal.throwIfAborted();
      for (const name of scratch) {
        unlinkSync(join(dir, name));
        scratch.delete(name);
      }
      const replacing = previous?.generation !== result.root.generation;
      reserve(size, dir, result.stats.written, replacing);
      syncDirectorySync(dir);
      const bytes = encodeRoot(result.root);
      const stamp = digest(bytes);
      new Directory(dir, result.root);
      const references = new Map(replacing ? undefined : resident?.references);
      for (const [id, delta] of result.references) {
        const n = (references.get(id) ?? 0) + delta;
        check(n >= 0);
        references.set(id, n);
      }
      const item: Resident = { scope, dir, references,
        source: { ...source, journal: null }, stamp, root: result.root, receipts: [], idValidationMs: 0,
        stats: { ...result.stats, idValidationMs: resident?.idValidationMs ?? 0 } };
      await underLock(async () => {
        signal.throwIfAborted();
        check(matches(root, capture(scope, source).root) && readRoot(dir)?.stamp === disk?.stamp, "stale");
        try { await replaceNamespaceFile(ns, "root", bytes); }
        catch (error) {
          if (readRoot(dir)?.stamp !== stamp) throw error;
        }
        published = true;
        admit(item);
        remember(item);
      });
      if (replacing) reclaim(dir, result.root, { stats: item.stats });
      else if (!hasReaders(dir)) {
        for (const [id, n] of references) {
          if (n) continue;
          unlinkSync(join(dir, segmentName(result.root.generation, id)));
          references.delete(id);
        }
      }
      return item;
    } finally {
      if (!published) for (const name of staged) scratch.add(name);
      for (const name of scratch) unlinkSync(join(dir, name));
    }
  }, { createTarget: false });
  return entry;
}

interface Flight {
  abort: AbortController;
  waiters: Set<(bytes: number) => void>;
  work: Promise<Resident>;
}

export async function ensureIndex(scope: TranscriptScope, signal?: AbortSignal,
  onProgress?: (bytes: number) => void): Promise<Snapshot> {
  enabled();
  signal?.throwIfAborted();
  check(isValidSessionId(scope.sessionId), "scope");
  const jobs = active.get(scope.repository) ?? new Map<string, Flight>();
  active.set(scope.repository, jobs);
  const key = tuple(scope.sessionId, scope.profile ?? "", scope.recipient ?? "", scope.family ?? "",
    scope.lineage ?? "", ...(scope.epochs?.() ?? []));
  let flight = jobs.get(key);
  if (!flight || flight.abort.signal.aborted) {
    const abort = new AbortController();
    const waiters = new Set<(bytes: number) => void>();
    const work = queue.then(() => prepare(scope, abort.signal, bytes => {
      for (const waiter of waiters) waiter(bytes);
    })).finally(() => {
      if (jobs.get(key)?.abort === abort) jobs.delete(key);
    });
    queue = work.then(() => {}, () => {});
    flight = { work, abort, waiters };
    jobs.set(key, flight);
  }
  const job = flight;
  return new Promise<Snapshot>((resolve, reject) => {
    const progress = (n: number) => {
      try { onProgress?.(n); } catch (error) { detach(); reject(error); }
    };
    const detach = () => {
      signal?.removeEventListener("abort", cancel);
      job.waiters.delete(progress);
      if (!job.waiters.size) job.abort.abort();
    };
    const cancel = () => { detach(); reject(signal?.reason); };
    job.waiters.add(progress);
    signal?.addEventListener("abort", cancel, { once: true });
    job.work.then(entry => {
      if (!job.waiters.has(progress)) return;
      detach();
      try {
        check(pins.size < 128, "resource");
        const item = { ...entry, scope };
        admit(item);
        const { generation, commit, totals, rows } = entry.root;
        const snapshot = Object.freeze({ generation, commit, turns: totals[0], rows, stats: Object.freeze(entry.stats) });
        const unlock = lockfile.lockSync(join(entry.dir, `p-${generation}-${randomId()}`), {
          realpath: false,
          // The heartbeat has already relinquished ownership. Invalidate only its snapshot.
          onCompromised: () => { pins.delete(snapshot); },
        });
        pins.set(snapshot, { entry: item, cursors: new Cursors(), unlock });
        resolve(snapshot);
      } catch (error) { reject(errorFor(error)); }
    }, error => { detach(); reject(errorFor(error)); });
  });
}

export function release(snapshot: Snapshot) {
  const pin = pins.get(snapshot);
  pins.delete(snapshot);
  pin?.unlock();
}

export function verifySnapshot(snapshot: Snapshot) {
  enabled();
  const pin = pins.get(snapshot);
  check(pin, "stale");
  try { admit(pin.entry); } catch (error) { throw errorFor(error); }
}

export function accessTranscript<T>(snapshot: Snapshot, work: (reader: RangeReader, cursors: Cursors) => T): T {
  enabled();
  const pin = pins.get(snapshot);
  check(pin, "stale");
  const { entry, cursors } = pin;
  try {
    const source = admit(entry);
    const tree = new Directory(entry.dir, entry.root);
    const reader = new RangeReader(tree, entry.root, source,
      row => entry.scope.repository.normalizeStoredOutputCapture(source.sessionId, row));
    const result = work(reader, cursors);
    admit(entry);
    return result;
  } catch (error) {
    if (error instanceof TranscriptIndexError && ["stale", "corrupt"].includes(error.code)
      && trusted.get(entry.root.key)?.stamp === entry.stamp && !entry.receipts.length) {
      trusted.delete(entry.root.key);
      appendObservers().delete(entry.source.path);
    }
    throw errorFor(error);
  }
}

export async function readTurns(snapshot: Snapshot, request: CursorRequest, limit?: number) {
  return accessTranscript(snapshot, (reader, cursors) => cursors.read(reader, request, limit));
}

export async function locate(snapshot: Snapshot, target: LocateTarget) {
  return accessTranscript(snapshot, (reader, cursors) => cursors.locate(reader, target));
}
