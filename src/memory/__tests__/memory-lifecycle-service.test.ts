import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requiredFixture } from "../../__tests__/support/required-fixture.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { MemoryManager, RETIRED_MEMORY_DIR } from "../memory-manager.js";
import { MemoryLifecycleService, type MemoryLifecycleReviewer } from "../memory-lifecycle-service.js";
import { MemoryUsageLog } from "../memory-usage-log.js";

let dir: string;
let store: MemoryManager;
const NOW = new Date("2026-12-21T00:00:00.000Z");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ave-memory-lifecycle-"));
  store = new MemoryManager({ aveDir: dir });
  store.load();
});

afterEach(async () => {
  await cleanupTmpDir(dir);
});

const save = (title: string, content: string, extra: Record<string, unknown> = {}) =>
  store.saveMemory(title, content, { kind: "fact", source: "user", ...extra }, "user");

function reviewer(answer: (prompt: string) => string): MemoryLifecycleReviewer & { review: ReturnType<typeof vi.fn> } {
  return { review: vi.fn(async (_task: string, prompt: string) => answer(prompt)) };
}

const answer = (retire: unknown[] = [], expire: unknown[] = []) => JSON.stringify({ v: 1, retire, expire });
const retiredFiles = () => {
  try {
    return readdirSync(join(dir, "memories", RETIRED_MEMORY_DIR)).filter((name) => name.endsWith(".md"));
  } catch {
    return [];
  }
};

describe("memory lifecycle pass", () => {
  it("retires stale and superseded memories softly and excludes them from selection", async () => {
    const old = await save("Office", "The office is on the third floor.");
    const current = await save("Office move", "The office moved to the fifth floor.");
    const service = new MemoryLifecycleService({
      memoryManager: store,
      memoryReviewer: reviewer(() => answer([{ id: old.entry.id, reason: "office moved", supersededBy: current.entry.id }])),
      now: () => NOW,
    });
    expect(await service.runPass({})).toEqual({ expiredRetired: 0, retired: 1, expirySet: 0 });
    expect(store.listMemoryEntries().map((entry) => entry.title)).toEqual(["Office move"]);
    expect(store.selectRelevantMemories("office floor").entries.map((entry) => entry.title)).toEqual(["Office move"]);
    expect(retiredFiles()).toHaveLength(1);
  });

  it("never retires or expires a pinned memory and refuses an answer that names one", async () => {
    const pinned = await save("Language", "Answer in Korean.", { pinned: true });
    await save("Editor", "The user uses Zed.");
    for (const bad of [
      answer([{ id: pinned.entry.id, reason: "unused", supersededBy: "" }]),
      answer([], [{ id: pinned.entry.id, expiresAt: "2027-02-01T00:00:00Z" }]),
    ]) {
      const result = await new MemoryLifecycleService({ memoryManager: store, memoryReviewer: reviewer(() => bad), now: () => NOW }).runPass({});
      expect(result.refused).toBe("pinned-target");
    }
    expect(store.listMemoryEntries().map((entry) => entry.title).sort()).toEqual(["Editor", "Language"]);
    expect(store.listMemoryEntries().find((entry) => entry.title === "Language")?.expiresAt).toBeUndefined();
  });

  it("refuses the whole answer when one item is invalid, retiring nothing", async () => {
    const a = await save("A fact", "Alpha.");
    await save("B fact", "Beta.");
    const result = await new MemoryLifecycleService({
      memoryManager: store,
      memoryReviewer: reviewer(() => answer([
        { id: a.entry.id, reason: "stale", supersededBy: "" },
        { id: "99999999-9999-4999-8999-999999999999", reason: "stale", supersededBy: "" },
      ])),
      now: () => NOW,
    }).runPass({});
    expect(result).toMatchObject({ retired: 0, refused: "unknown-id" });
    expect(store.listMemoryEntries()).toHaveLength(2);
  });

  it("retires nothing when the model request fails", async () => {
    await save("A fact", "Alpha.");
    await save("B fact", "Beta.");
    const failing: MemoryLifecycleReviewer = { review: vi.fn(async () => { throw new Error("offline"); }) };
    const result = await new MemoryLifecycleService({ memoryManager: store, memoryReviewer: failing, now: () => NOW }).runPass({});
    expect(result).toMatchObject({ retired: 0, refused: "model-failed" });
    expect(store.listMemoryEntries()).toHaveLength(2);
  });

  it("sets expiresAt for time-bound facts and later retires them without a model", async () => {
    const trip = await save("Trip", "The user is travelling until January 5.");
    await save("Editor", "The user uses Zed.");
    const service = new MemoryLifecycleService({
      memoryManager: store,
      memoryReviewer: reviewer(() => answer([], [{ id: trip.entry.id, expiresAt: "2027-01-05T00:00:00Z" }])),
      now: () => NOW,
    });
    expect(await service.runPass({})).toMatchObject({ expirySet: 1 });
    expect(store.listMemoryEntries().find((entry) => entry.title === "Trip")?.expiresAt).toBe("2027-01-05T00:00:00.000Z");

    await store.setMemoryExpiresAt(trip.entry.id ?? "", "2020-01-01T00:00:00.000Z", {});
    const quiet = reviewer(() => answer());
    const later = await new MemoryLifecycleService({ memoryManager: store, memoryReviewer: quiet, now: () => NOW }).runPass({});
    expect(later.expiredRetired).toBe(1);
    expect(retiredFiles()).toHaveLength(1);
  });

  it("tells the model how many conversations each memory went unused", async () => {
    const used = await save("Used", "Used memory.");
    const unused = await save("Unused", "Unused memory.");
    const usage = new MemoryUsageLog({ aveDir: dir, now: () => new Date(Date.now() + 1_000) });
    for (const sessionId of ["s1", "s2", "s3"]) usage.record({ memoryIds: [used.entry.id ?? ""], via: "injected", sessionId });
    await usage.whenIdle();
    let prompt = "";
    await new MemoryLifecycleService({
      memoryManager: store,
      memoryReviewer: reviewer((text) => { prompt = text; return answer(); }),
      readUsage: () => usage.readUsage(),
      now: () => NOW,
    }).runPass({});
    const notes = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1)) as Array<{ id: string; conversationsWithoutUse: number }>;
    expect(notes.find((note) => note.id === unused.entry.id)?.conversationsWithoutUse).toBe(3);
    expect(notes.find((note) => note.id === used.entry.id)?.conversationsWithoutUse).toBe(0);
  });

  it("runs each scope at most once per interval on idle, and unchanged memories once a week", async () => {
    await save("A fact", "Alpha.");
    await save("B fact", "Beta.");
    const quiet = reviewer(() => answer());
    let now = NOW.getTime();
    const service = new MemoryLifecycleService({ memoryManager: store, memoryReviewer: quiet, minIntervalMs: 1_000, now: () => new Date(now) });
    await service.runOnIdle();
    await service.runOnIdle();
    expect(quiet.review).toHaveBeenCalledTimes(1);
    now += 1_001;
    await service.runOnIdle();
    expect(quiet.review).toHaveBeenCalledTimes(1);
    await save("C fact", "Gamma.");
    now += 1_001;
    await service.runOnIdle();
    expect(quiet.review).toHaveBeenCalledTimes(2);
    now += 7 * 24 * 60 * 60 * 1000;
    await service.runOnIdle();
    expect(quiet.review).toHaveBeenCalledTimes(3);
  });

  it("does not offer a memory again that the person brought back, and a passed end date does not follow it", async () => {
    const keptId = requiredFixture((await save("Office", "The office is on the third floor.")).entry.id);
    await save("A fact", "Alpha.");
    await save("B fact", "Beta.");
    await store.setMemoryExpiresAt(keptId, "2020-01-01T00:00:00.000Z", {});
    const asked = reviewer(() => answer());
    const service = new MemoryLifecycleService({ memoryManager: store, memoryReviewer: asked, now: () => NOW });
    expect((await service.runPass({})).expiredRetired).toBe(1);
    await store.restoreRetiredMemory(requiredFixture(retiredFiles()[0]), {}, "user");
    expect(store.listMemoryEntries().map((entry) => entry.title)).toContain("Office");
    await service.runPass({});
    expect(store.listMemoryEntries().map((entry) => entry.title)).toContain("Office");
    expect(asked.review.mock.calls.every(([, prompt]) => !prompt.includes(keptId))).toBe(true);
  });

  it("keeps the cadence across a restart: a new service on the same store does not run a pass again", async () => {
    await save("A fact", "Alpha.");
    await save("B fact", "Beta.");
    const first = reviewer(() => answer());
    await new MemoryLifecycleService({ memoryManager: store, memoryReviewer: first, now: () => NOW }).runOnIdle({ projectRoot: "/work/alpha" });
    expect(first.review).toHaveBeenCalledTimes(1);
    const reopened = new MemoryManager({ aveDir: dir });
    reopened.load();
    const afterRestart = reviewer(() => answer());
    const oneHourLater = new Date(NOW.getTime() + 60 * 60 * 1000);
    await new MemoryLifecycleService({ memoryManager: reopened, memoryReviewer: afterRestart, now: () => oneHourLater }).runOnIdle({ projectRoot: "/work/alpha" });
    expect(afterRestart.review).not.toHaveBeenCalled();
    expect(reopened.readLifecycleLastRun({})).toBe(NOW.getTime());
    expect(reopened.readLifecycleLastRun({ projectRoot: "/work/alpha" })).toBe(NOW.getTime());
  });

  it("does not trust a recorded run in the future: the pass runs and rewrites the mark", async () => {
    await save("A fact", "Alpha.");
    await save("B fact", "Beta.");
    await store.recordLifecycleRun({}, NOW.getTime() + 24 * 60 * 60 * 1000);
    const quiet = reviewer(() => answer());
    await new MemoryLifecycleService({ memoryManager: store, memoryReviewer: quiet, now: () => NOW }).runOnIdle();
    expect(quiet.review).toHaveBeenCalledTimes(1);
    expect(store.readLifecycleLastRun({})).toBe(NOW.getTime());
  });

  it("counts expiries against the per-pass cap and refuses an expiry closer than one day", async () => {
    const notes: Array<Awaited<ReturnType<typeof save>>> = [];
    for (let index = 0; index < 12; index += 1) notes.push(await save(`Fact ${index}`, `Fact number ${index}.`));
    const soon = new Date(NOW.getTime() + 60 * 60 * 1000).toISOString();
    const later = "2027-03-01T00:00:00.000Z";
    const retire = notes.slice(0, 5).map((note) => ({ id: note.entry.id, reason: "stale", supersededBy: "" }));
    const expire = notes.slice(5, 11).map((note) => ({ id: note.entry.id, expiresAt: later }));
    const tooMany = await new MemoryLifecycleService({ memoryManager: store, memoryReviewer: reviewer(() => answer(retire, expire)), now: () => NOW }).runPass({});
    expect(tooMany).toMatchObject({ retired: 0, expirySet: 0, refused: "too-many" });
    const tooSoon = await new MemoryLifecycleService({
      memoryManager: store, memoryReviewer: reviewer(() => answer([], [{ id: notes[0]?.entry.id, expiresAt: soon }])), now: () => NOW,
    }).runPass({});
    expect(tooSoon).toMatchObject({ expirySet: 0, refused: "expires-at" });
    expect(store.listMemoryEntries().every((entry) => entry.expiresAt === undefined)).toBe(true);
  });
});
