import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { expect, it, vi } from "vitest";
import { question, SESSION_ID, transcriptFixture } from "../../__tests__/support/transcript-index.js";
import * as storage from "../../main/storage/feature-namespace.js";
import { ensureIndex, locate, readTurns, release } from "../transcript-index.js";
import { digest, randomId, readAt, readRoot, segmentName } from "../transcript-index-format.js";
import { SegmentHandoff } from "../transcript-index-handoff.js";

vi.mock("../../main/storage/feature-namespace.js", async original => ({ ...await original<typeof storage>() }));

const fixture = transcriptFixture();

it("expires a compromised reader without throwing from its heartbeat", async () => {
  const { dir, write, build } = fixture();
  write([question("first")]);
  release(await build());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const snapshot = await build();
    const store = join(dir, "transcript-index");
    const folder = join(store, readdirSync(store)[0]);
    const lease = readdirSync(folder).find(name => name.startsWith("p-"));
    if (!lease) throw new Error("Missing reader lease");
    rmdirSync(join(folder, lease));
    vi.advanceTimersByTime(10000);
    await expect(readTurns(snapshot, { kind: "latest" })).rejects.toMatchObject({ code: "stale" });
    await expect(locate(snapshot, { turn: 0 })).rejects.toMatchObject({ code: "stale" });
    release(snapshot);
    release(snapshot);
  } finally { vi.useRealTimers(); }
  expect((await readTurns(await build(), { kind: "latest" })).messages).toEqual([question("first")]);
});

it("discards a mixed build when the journal changes", async () => {
  const { write, build, dir } = fixture();
  write([question("first")]);
  let changed = false;
  await expect(build(undefined, () => {
    if (!changed) {
      changed = true;
      const folder = join(dir, "sessions", SESSION_ID);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "turn-inflight.json"), JSON.stringify({ v: 1, startedAt: 42 }));
    }
  })).rejects.toMatchObject({ code: "stale" });
  expect((await readTurns(await build(), { kind: "latest" })).messages[0]).toEqual(question("first"));
});

it("rejects a same-length replacement even when its mtime is restored", async () => {
  const { path, write, build } = fixture();
  write([question("first")]);
  const before = statSync(path);
  const initial = await build();
  renameSync(path, `${path}.old`);
  write([question("other")]);
  utimesSync(path, before.atime, before.mtime);
  await expect(readTurns(initial, { kind: "latest" })).rejects.toMatchObject({ code: "stale" });
  expect((await readTurns(await build(), { kind: "latest" })).messages).toEqual([question("other")]);
});

it("rebuilds bad versions, lengths, root counts, pointers and digests without mutating the source", async () => {
  const { dir, path, write, build } = fixture();
  write([question("first")]);
  const original = readFileSync(path);
  const store = join(dir, "transcript-index");
  let snapshot = await build();
  const file = join(store, readdirSync(store)[0], "root");
  for (const offset of [8, 12, 16, 408, 448, 488, 496, 503, 4095, -1]) {
    const bytes = readFileSync(file);
    expect(bytes.length).toBe(4096);
    expect(bytes.toString("ascii", 0, 8)).toBe("AVETR001");
    if (offset >= 0) bytes[offset] ^= 255;
    if (offset < 4064) createHash("sha256").update(bytes.subarray(0, 4064)).digest().copy(bytes, 4064);
    writeFileSync(file, offset < 0 ? bytes.subarray(0, 100) : bytes);
    const next = await build();
    expect(next.generation).not.toBe(snapshot.generation);
    expect((await readTurns(next, { kind: "latest" })).messages).toEqual([question("first")]);
    snapshot = next;
  }
  expect(readFileSync(path)).toEqual(original);
}, 30000);

it("cancels waiters independently and stops a final waiter during construction", async () => {
  const { write, build } = fixture();
  write([question("first")]);
  const one = new AbortController();
  const first = build(one.signal);
  const second = build();
  one.abort();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  expect((await second).turns).toBe(1);
  write([question("next")]);
  const last = new AbortController();
  await expect(build(last.signal, () => last.abort())).rejects.toMatchObject({ name: "AbortError" });
  expect((await build()).rows).toBe(1);
});

it.each(["rebuild", "append"])("cleans abandoned root stages under maintenance on %s", async mode => {
  const { dir, sessions, build } = fixture();
  const rows = [question("first")];
  await sessions.saveSession(SESSION_ID, rows);
  const prior = await build();
  const store = join(dir, "transcript-index");
  const folder = join(store, readdirSync(store)[0]);
  const stage = `root.${"b".repeat(32)}.tmp`;
  const unrelated = "root.other.tmp";
  writeFileSync(join(folder, stage), readFileSync(join(folder, "root")));
  writeFileSync(join(folder, unrelated), "unrelated");
  rows.push(question("next"));
  if (mode === "append") expect(await sessions.appendSessionProgress(SESSION_ID, rows)).toBe("appended");
  else await sessions.saveSession(SESSION_ID, rows);
  const next = await build();
  if (mode === "append") {
    expect(next).toMatchObject({ generation: prior.generation, commit: 2, stats: { fullScans: 0, reclaimVisits: 0 } });
  } else expect(next.generation).not.toBe(prior.generation);
  expect((await readTurns(next, { kind: "latest" })).messages).toEqual(rows);
  expect(readdirSync(folder)).not.toContain(stage);
  expect(readFileSync(join(folder, unrelated), "utf8")).toBe("unrelated");
});

async function publishedIndex(layout: string) {
  const { dir, write, scope, build } = fixture();
  write([question("first")]);
  // Change only policy on the next build so the published source stays readable.
  release(await ensureIndex({ ...scope, epochs: () => ["initial"] }));
  const store = join(dir, "transcript-index");
  const folder = join(store, readdirSync(store)[0]);
  const disk = readRoot(folder);
  if (!disk?.root) throw new Error("Missing published root");
  const { generation, manifest } = disk.root;
  const tagged = segmentName(generation, manifest.segment);
  const name = layout === "untagged" ? `s-${manifest.segment}` : tagged;
  if (name !== tagged) renameSync(join(folder, tagged), join(folder, name));
  const lease = join(folder, layout === "untagged" ? `p-${randomId()}` : `p-${generation}-${randomId()}`);
  function checkManifest() {
    expect(digest(readAt(join(folder, name), manifest.offset, manifest.length))).toBe(manifest.digest);
  }
  checkManifest();
  return { build, folder, disk, name, lease, checkManifest, write };
}

it.each(["tagged", "untagged"])("keeps the published %s index readable after cancellation", async layout => {
  const { build, folder, disk, name, checkManifest } = await publishedIndex(layout);
  const controller = new AbortController();
  await expect(build(controller.signal, () => controller.abort())).rejects.toMatchObject({ name: "AbortError" });
  expect(readRoot(folder)).toEqual(disk);
  checkManifest();
  expect((await readTurns(await build(), { kind: "latest" })).messages).toEqual([question("first")]);
  expect(readdirSync(folder)).not.toContain(name);
});

it.each(["tagged", "untagged"])("retains %s segments pinned during a rebuild until release", async layout => {
  const { build, folder, disk, name, lease, checkManifest, write } = await publishedIndex(layout);
  let unlock: (() => void) | undefined;
  try {
    const next = await build(undefined, () => {
      if (unlock) return;
      expect(readRoot(folder)).toEqual(disk);
      unlock = lockfile.lockSync(lease, { realpath: false });
    });
    expect(unlock).toBeDefined();
    expect(next.generation).not.toBe(disk.root?.generation);
    checkManifest();
  } finally { unlock?.(); }
  write([question("next")]);
  expect((await readTurns(await build(), { kind: "latest" })).messages).toEqual([question("next")]);
  expect(readdirSync(folder)).not.toContain(name);
});

it("pins immutable segments until readers release their snapshots", async () => {
  const { dir, write, build } = fixture();
  write([question("old")]);
  const old = await build();
  const store = join(dir, "transcript-index");
  const folder = join(store, readdirSync(store)[0]);
  const segment = readdirSync(folder).find(name => name.startsWith("s-"));
  if (!segment) throw new Error("Missing segment");
  const file = join(folder, segment);
  const bytes = readFileSync(file);
  write([question("new")]);
  const current = await build();
  expect(current.generation).not.toBe(old.generation);
  expect(readFileSync(file)).toEqual(bytes);
});

it("suspends without blocking the event loop and keeps cancellation terminal", async () => {
  const writer = new SegmentHandoff();
  const scanner = new SegmentHandoff(writer.state);
  await scanner.claim();
  const pending = scanner.claim();
  await new Promise<void>(resolve => setImmediate(resolve));
  writer.stop();
  writer.complete();
  await expect(pending).rejects.toThrow("stale");
  await expect(scanner.claim()).rejects.toThrow("stale");
});

it("rejects late final-segment corruption before publishing and cleans up the stage", async () => {
  const { write, build } = fixture();
  write([question("first")]);
  const save = storage.writeNewNamespaceFile;
  const stopped = vi.spyOn(SegmentHandoff.prototype, "stop");
  let folder = "";
  const writer = vi.spyOn(storage, "writeNewNamespaceFile").mockImplementationOnce(async (ns, name, bytes) => {
    folder = ns.dir;
    await save(ns, name, bytes);
    // The worker can finish before the final storage operation.
    await vi.waitFor(() => expect(stopped).toHaveBeenCalled());
    const corrupt = Buffer.from(bytes);
    corrupt[corrupt.length - 1] ^= 1;
    writeFileSync(join(folder, name), corrupt);
  });
  try {
    await expect(build()).rejects.toMatchObject({ code: "corrupt" });
    expect(readdirSync(folder).filter(name => name === "root" || name.startsWith("s-"))).toEqual([]);
    expect((await build()).rows).toBe(1);
  } finally {
    writer.mockRestore();
    stopped.mockRestore();
  }
});

it("overlaps a single bounded write with scanning and locates both sides of the merged owner runs", async () => {
  const { path, build } = fixture();
  const fd = openSync(path, "w");
  try {
    for (let start = 0; start < 132000; start += 1000) {
      const rows = Array.from({ length: 1000 }, (_, i) => JSON.stringify(question(String(start + i))));
      writeFileSync(fd, `${rows.join("\n")}\n`);
    }
  } finally { closeSync(fd); }
  const save = storage.writeNewNamespaceFile;
  let resumed = false;
  let active = 0, peak = 0, largest = 0, writes = 0;
  const writer = vi.spyOn(storage, "writeNewNamespaceFile").mockImplementation(async (ns, name, bytes) => {
    active++;
    writes++;
    peak = Math.max(peak, active);
    largest = Math.max(largest, bytes.length);
    try {
      if (writes === 1) await vi.waitFor(() => expect(resumed).toBe(true), { timeout: 5000 });
      await save(ns, name, bytes);
    } finally { active--; }
  });
  try {
    const snapshot = await build(undefined, () => {
      if (active) resumed = true;
    });
    expect(peak).toBe(1);
    expect(writes).toBeGreaterThan(1);
    expect(largest).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(snapshot.stats.spills).toBeGreaterThan(0);
    for (const index of [0, 13200, 131071, 131999]) {
      expect(await locate(snapshot, { messageId: String(index) })).toMatchObject({ turn: index, ordinal: index });
    }
  } finally {
    writer.mockRestore();
  }
}, 30000);
