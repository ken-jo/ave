import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { createReadStream, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionRepository } from "../../src/memory/session-repository.js";
import { ensureIndex, locate, readTurns, release } from "../../src/memory/transcript-index.js";
import { MIB, SESSION_ID, sessionPath, STRIDE, turn } from "./transcript-scale/fixture.js";
import { type Sample, type Stage, summarize } from "./transcript-scale/results.js";

function rows(i: number) { return turn(i).trimEnd().split("\n").map(line => JSON.parse(line)); }
function encoded(messages: unknown[]) { return messages.map(row => `${JSON.stringify(row)}\n`).join(""); }
function verify(messages: unknown[], start: number, count: number) {
  assert.equal(messages.length, count * 4);
  for (let i = 0; i < count; i++) assert.equal(encoded(messages.slice(4 * i, 4 * i + 4)), turn(start + i));
}

async function measure(home: string, size: number, trials: number, recovery: boolean) {
  process.env.AVE_TRANSCRIPT_INDEX = "1";
  const repository = new SessionRepository({ aveDir: home });
  const scope = { repository, sessionId: SESSION_ID };
  const count = size * MIB / STRIDE;
  const path = sessionPath(home);
  const digest = createHash("sha256");
  const history: unknown[] = [];
  let turns = 0;
  async function extend(n: number) {
    const prefix = history.length;
    for (let i = 0; i < n; i++) {
      const batch = rows(turns++);
      history.push(...batch);
      digest.update(encoded(batch));
    }
    if (!prefix) await repository.saveSession(SESSION_ID, history);
    else assert.equal(await repository.appendSessionProgress(SESSION_ID, history), "appended");
    // Only the validated ID prefix is inspected on the next ordinary extension.
    for (let i = prefix; i < history.length; i++) history[i] = { meta: { messageId: `m${i}` } };
  }
  async function verifyFile(expected = digest.copy().digest("hex")) {
    assert.equal(statSync(path).size, turns * STRIDE);
    const actual = createHash("sha256");
    for await (const bytes of createReadStream(path)) actual.update(bytes);
    assert.equal(actual.digest("hex"), expected);
  }
  const names = recovery ? ["index-recover"] : ["index-cold", "index-latest16", "index-navigation", "index-append1"];
  const samples = new Map(names.map(name => [name, [] as Sample[]]));
  const ranges: [number, number][][] = [];
  const boundary: { commit: number; treeVisits: number; reclaimVisits: number }[] = [];
  const record = (name: string, ms: number, stats: Record<string, number>) => {
    const memory = process.memoryUsage();
    samples.get(name)?.push({ ms, ...stats, peakMiB: process.resourceUsage().maxRSS / 1024,
      externalMiB: memory.external / MIB, heapMiB: memory.heapUsed / MIB });
  };
  const store = join(home, "transcript-index");
  function root() {
    const key = readdirSync(store).find(value => /^[0-9a-f]{64}$/.test(value));
    assert(key);
    return join(store, key, "root");
  }
  const latest = { kind: "latest" } as const;
  async function recover() {
    // This process never constructs the writer's history. Check each page in place
    // and drop it before replaying the preceding interval.
    const proof = JSON.parse(readFileSync(join(home, "proof.json"), "utf8"));
    turns = proof.turns;
    assert.equal(turns, count + 65);
    for (let i = -1; i < trials; i++) {
      writeFileSync(root(), "torn");
      global.gc?.();
      const start = performance.now();
      const recovered = await ensureIndex(scope);
      try {
        assert.equal(recovered.rows, turns * 4);
        let page = await readTurns(recovered, latest);
        verify(page.messages, turns - 16, 16);
        const elapsed = performance.now() - start;
        if (i === -1) {
          assert.equal(page.end, turns);
          while (page.start) {
            const end = page.start;
            page = await readTurns(recovered, { kind: "before", cursor: page.before }, 64);
            assert.equal(page.end, end);
            assert.equal(page.start, Math.max(0, end - 64));
            verify(page.messages, page.start, end - page.start);
          }
        }
        record(names[0], elapsed, { rows: recovered.rows, readBytes: recovered.stats.sourceBytes });
      } finally { release(recovered); }
    }
    await verifyFile(proof.hash);
  }
  async function exercise() {
    await extend(1);
    while (turns < count) await extend(Math.min(512, count - turns));
    await verifyFile();
    for (let i = -1; i < trials; i++) {
      if (i >= 0) unlinkSync(root());
      const heapBeforeGc = process.memoryUsage().heapUsed / MIB;
      global.gc?.();
      const heapAfterGc = process.memoryUsage().heapUsed / MIB;
      let start = performance.now();
      const snapshot = await ensureIndex(scope);
      const cold = performance.now() - start;
      try {
        assert.equal(snapshot.rows, count * 4);
        assert.equal(snapshot.turns, count);
        record(names[0], cold, { heapBeforeGc, heapAfterGc, readBytes: snapshot.stats.sourceBytes, written: snapshot.stats.written,
          amplification: snapshot.stats.written / (count * STRIDE), spills: snapshot.stats.spills });
        start = performance.now();
        const page = await readTurns(snapshot, latest);
        verify(page.messages, count - 16, 16);
        record(names[1], performance.now() - start, { readBytes: page.sourceBytes, indexBytes: page.indexBytes });
        start = performance.now();
        const prev = await readTurns(snapshot, { kind: "before", cursor: page.before });
        verify(prev.messages, count - 32, 16);
        const next = await readTurns(snapshot, { kind: "after", cursor: prev.after });
        verify(next.messages, count - 16, 16);
        const mid = Math.floor(count / 2);
        const address = await locate(snapshot, { messageId: `m${4 * mid}` });
        assert(address.kind === "address" && address.turn === mid);
        const around = await readTurns(snapshot, { kind: "around", cursor: address.cursor });
        verify(around.messages, mid - 8, 16);
        record(names[2], performance.now() - start, { turns: 48 });
      } finally { release(snapshot); }
    }

    // Include both sides of the former sweep boundary in the measured window.
    for (let i = trials - 64; i < trials; i++) {
      const prior = await ensureIndex(scope);
      release(prior);
      let next: Awaited<ReturnType<typeof ensureIndex>> | undefined;
      try {
        await repository.beginTurnJournal(SESSION_ID, turns);
        await repository.writeTurnPartial(SESSION_ID, turns,
          { content: "pending", messageId: `m${4 * turns + 3}`, updatedAt: turns });
        const start = performance.now();
        await extend(1);
        const written = performance.now();
        next = await ensureIndex(scope);
        const published = performance.now();
        const page = await readTurns(next, latest, 1);
        verify(page.messages, turns - 1, 1);
        assert.equal(next.commit, prior.commit + 1);
        assert.equal(next.generation, prior.generation);
        assert.equal(next.stats.fullScans, 0);
        assert(next.stats.sourceBytes < size * MIB);
        const { treeVisits, reclaimVisits } = next.stats;
        assert(treeVisits > 0);
        assert.equal(reclaimVisits, 0);
        if (next.commit >= 63) boundary.push({ commit: next.commit, treeVisits, reclaimVisits });
        if (i < -1) continue;
        ranges.push(next.stats.ranges);
        record(names[3], published - start, { publishMs: published - written, idValidationMs: next.stats.idValidationMs,
          fullScans: next.stats.fullScans, treeVisits, reclaimVisits, sourceBytes: next.stats.sourceBytes, writes: next.stats.written,
          indexBytes: next.stats.indexBytes, commit: next.commit, amplification: next.stats.written / STRIDE });
      } finally {
        if (next) release(next);
        repository.endTurnJournal(SESSION_ID);
        repository.clearTurnJournal(SESSION_ID);
      }
    }
    await verifyFile();
    writeFileSync(root(), "torn");
    const stop = new AbortController();
    await assert.rejects(ensureIndex(scope, stop.signal, () => stop.abort()), { name: "AbortError" });
    let pending: Promise<void> | undefined;
    await assert.rejects(ensureIndex(scope, undefined, () => { pending ??= extend(1); }), { code: "stale" });
    await pending;
    await verifyFile();
    writeFileSync(join(home, "proof.json"), JSON.stringify({ turns, hash: digest.digest("hex") }));
  }
  try {
    if (recovery) await recover();
    else await exercise();
  } catch (error) {
    console.error(error);
    for (const group of samples.values()) group.push({ error: "index verification failed" });
  } finally { repository.closeSearchIndex(); }
  const stages: Record<string, Stage> = {};
  for (const [name, group] of samples) stages[name] = { ...summarize(group, trials), ...{ samples: group, ...(name === names[3] ? { ranges, boundary } : {}) } };
  return stages;
}

const [home, size, trials, phase] = process.argv.slice(2);
if (home !== process.env.AVE_HOME || !home) throw new Error("Missing isolated benchmark home");
const recovery = phase === "recover";
writeFileSync(join(home, recovery ? "recover.json" : "index.json"),
  JSON.stringify(await measure(home, Number(size), Number(trials), recovery)));
