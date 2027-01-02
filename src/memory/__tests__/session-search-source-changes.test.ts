import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deferred } from "../../__tests__/support/deferred.js";
import { useTempDirs } from "../../__tests__/test-helpers.js";
import { SessionSearchIndex, type SessionSearchIndexPolicy } from "../session-search-index.js";
import { WindowsSessionRepository } from "../session-repository-win32.js";
import { liveTurnJournals, SessionRepository } from "../session-repository.js";
import * as journal from "../session-turn-journal.js";
import * as atomic from "../../lib/atomic-file.js";
import { metadataIfReadable } from "../session-metadata-read.js";

const ID = "aaaaaaaa-1111-4222-8333-444444444444";
const OTHER = "bbbbbbbb-1111-4222-8333-444444444444";
const PROJECT = "C:/example/workspace";
const ROW = { role: "user", content: "needle in the indexed text", meta: { messageId: "row-1" } };
const NEXT = { role: "assistant", content: "written meanwhile", meta: { messageId: "row-2" } };
const PARTIAL = { messageId: "row-2", content: "half an answer", updatedAt: 1001 };
const SNAPSHOT = { id: "one", triggeredAt: "2026-01-01T00:00:00.000Z", trigger: "auto-compact", ctxUsageAtTrigger: 0.9, summary: null, messageCountAtTrigger: 1, compactNum: 1 } as const;
const BUSY = { unanswered: "busy" };

type Policy = () => SessionSearchIndexPolicy;
interface Change {
  readonly name: string;
  readonly prepare?: (repository: WindowsSessionRepository) => Promise<unknown>;
  readonly apply: (repository: WindowsSessionRepository) => unknown;
  /** Matches of the same search once the change has settled. */
  readonly after: number;
}

const CHANGES: readonly Change[] = [
  { name: "the conversation is deleted", apply: r => r.deleteSession(ID), after: 0 },
  { name: "the conversation leaves the project", apply: r => r.saveSessionMetadata(ID, {}), after: 0 },
  { name: "the conversation moves to another project", apply: r => r.saveSessionMetadata(ID, { projectRoot: "C:/example/other" }), after: 0 },
  { name: "the project is removed", apply: r => r.detachSessionsFromProject(PROJECT), after: 0 },
  { name: "the transcript is replaced", apply: r => r.saveSession(ID, [NEXT]), after: 0 },
  { name: "another conversation is saved", apply: r => r.saveSession(OTHER, [NEXT]), after: 1 },
  { name: "a message is appended", apply: r => r.appendSessionProgress(ID, [ROW, NEXT]), after: 1 },
  { name: "messages are rewritten", apply: r => r.appendSessionProgress(ID, [NEXT]), after: 0 },
  { name: "the time stamp is renewed", apply: r => r.touchSessionTranscript(ID, { bump: true }), after: 1 },
  { name: "a compaction snapshot is written", apply: r => r.saveCheckpointSnapshot(ID, 1, [ROW]), after: 1 },
  {
    name: "a rewind drops a snapshot",
    prepare: r => r.saveSessionMetadata(ID, { projectRoot: PROJECT, checkpoints: [SNAPSHOT] }),
    apply: r => r.pruneCheckpointsDiscardedByRewind(ID, [{ role: "user", content: "", meta: { compactBoundary: true, compactNum: 1 } }]),
    after: 1,
  },
  {
    name: "a turn takes over an interrupted one",
    prepare: async r => {
      await r.beginTurnJournal(ID, 1000);
      await r.writeTurnPartial(ID, 1000, PARTIAL);
      r.endTurnJournal(ID);
    },
    apply: r => r.beginTurnJournal(ID, 2000),
    after: 1,
  },
  {
    name: "a turn ends with an unsaved answer",
    prepare: async r => {
      await r.beginTurnJournal(ID, 1000);
      await r.writeTurnPartial(ID, 1000, PARTIAL);
    },
    apply: r => r.endTurnJournal(ID),
    after: 1,
  },
  {
    name: "an interrupted answer is discarded",
    prepare: async r => {
      await r.beginTurnJournal(ID, 1000);
      await r.writeTurnPartial(ID, 1000, PARTIAL);
      r.endTurnJournal(ID);
    },
    apply: r => r.clearTurnJournal(ID),
    after: 1,
  },
];

describe("idle search reconciliation", () => {
  const makeDir = useTempDirs("ave-missing-search-");

  class Local extends SessionRepository {
    reconcile() { return this.reconcileMissingSearchRows(new AbortController().signal); }
  }
  class Windows extends WindowsSessionRepository {
    reconcile() { return this.reconcileMissingSearchRows(new AbortController().signal); }
  }

  class Scheduled extends Local {
    readonly attempts: Promise<boolean>[] = [];
    protected override reconcileMissingSearchRows(signal: AbortSignal) {
      const pass = super.reconcileMissingSearchRows(signal);
      this.attempts.push(pass);
      return pass;
    }
    countRows() { return this.withOpenIndex(index => index.rowCount()); }
  }

  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("continues on later idle turns until all 300 missing conversations are searchable", async () => {
    const aveDir = makeDir();
    const store = new Scheduled({ aveDir });
    try {
      await store.saveSession(ID, [ROW]);
      const text = JSON.stringify({ ...ROW, content: "a".repeat(12 * 1024) });
      for (let i = 0; i < 300; i++) {
        const id = `${OTHER.slice(0, -4)}${String(i).padStart(4, "0")}`;
        writeFileSync(join(aveDir, "sessions", `${id}.jsonl`), text);
      }
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await store.verifyOrRebuildSearchIndex();
      const insert = vi.spyOn(SessionSearchIndex.prototype, "insertMissingSessions");
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(15_000);
        expect(store.attempts).toHaveLength(i + 1);
        expect(await store.attempts[i]).toBe(i < 2);
      }
      vi.advanceTimersByTime(600_000);
      expect(store.attempts).toHaveLength(3);
      const ids = insert.mock.calls.flatMap(([rows]) => rows.map(row => row.sessionId));
      expect(ids).toHaveLength(300);
      expect(new Set(ids).size).toBe(300);
      expect(ids).not.toContain(ID);
      expect(store.countRows()).toBe(301);
    } finally { store.closeSearchIndex(); }
  }, 30_000);

  it.each(["save", "close"])("does not overlap idle passes and honors a foreground %s", async action => {
    const aveDir = makeDir();
    const store = new Scheduled({ aveDir });
    const entered = deferred<void>();
    const resume = deferred<void>();
    try {
      await store.saveSession(ID, [ROW]);
      writeFileSync(join(aveDir, "sessions", `${OTHER}.jsonl`), JSON.stringify(NEXT));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await store.verifyOrRebuildSearchIndex();
      const read = SessionSearchIndex.prototype.sessionIdsAfter;
      vi.spyOn(SessionSearchIndex.prototype, "sessionIdsAfter").mockImplementationOnce(function(this: SessionSearchIndex, cursor) {
        const rows = read.call(this, cursor);
        entered.resolve();
        return resume.promise.then(() => rows);
      });
      const insert = vi.spyOn(SessionSearchIndex.prototype, "insertMissingSessions");
      vi.advanceTimersByTime(15_000);
      await entered.promise;
      vi.advanceTimersByTime(120_000);
      expect(store.attempts).toHaveLength(1);
      if (action === "save") await store.saveSession(ID, [{ ...ROW, content: "foreground message" }]);
      else store.closeSearchIndex();
      resume.resolve();
      await expect(store.attempts[0]).rejects.toThrow();
      expect(insert).not.toHaveBeenCalled();
      vi.advanceTimersByTime(15_000);
      if (action === "save") {
        expect(store.attempts).toHaveLength(2);
        await store.attempts[1];
        expect(insert).toHaveBeenCalledTimes(1);
        expect(store.searchSessions("foreground")).toHaveLength(1);
        expect(store.searchSessions("written")).toHaveLength(1);
      }
      vi.advanceTimersByTime(600_000);
      expect(store.attempts).toHaveLength(action === "save" ? 2 : 1);
    } finally { resume.resolve(); store.closeSearchIndex(); }
  });

  it("backs off and stops on persistent contention without clearing another writer's repair marker", async () => {
    const aveDir = makeDir();
    const store = new Scheduled({ aveDir });
    const marker = join(aveDir, "sessions", ".search-repair.json");
    try {
      await store.saveSession(ID, [ROW]);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await store.verifyOrRebuildSearchIndex();
      writeFileSync(marker, "true");
      for (const seconds of [15, 15, 30, 60, 120, 240]) {
        const n = store.attempts.length;
        vi.advanceTimersByTime(seconds * 1000 - 1);
        expect(store.attempts).toHaveLength(n);
        vi.advanceTimersByTime(1);
        expect(store.attempts).toHaveLength(n + 1);
        await expect(store.attempts[n]).rejects.toThrow("Session source changed");
      }
      vi.advanceTimersByTime(600_000);
      expect(store.attempts).toHaveLength(6);
      expect(readFileSync(marker, "utf8")).toBe("true");
    } finally { store.closeSearchIndex(); }
  });

  it.each([{ name: "local", Store: Local }, { name: "Windows", Store: Windows }])(
    "adds only an absent conversation after boot without rebuilding the $name database", async ({ Store }) => {
      const aveDir = makeDir();
      const store = new Store({ aveDir });
      try {
        await store.saveSession(ID, [ROW]);
        const original = join(aveDir, "sessions", `${ID}.jsonl`);
        const lost = join(aveDir, "sessions", `${OTHER}.jsonl`);
        writeFileSync(lost, JSON.stringify(NEXT));
        writeFileSync(join(aveDir, "sessions", `${OTHER}.meta.json`), JSON.stringify({ projectRoot: PROJECT }));
        const scan = vi.spyOn(SessionSearchIndex.prototype, "sessionIdsAfter");
        const rebuild = vi.spyOn(SessionSearchIndex.prototype, "writeRebuiltSessions");
        const insert = vi.spyOn(SessionSearchIndex.prototype, "insertMissingSessions");
        await store.verifyOrRebuildSearchIndex();
        expect(scan).not.toHaveBeenCalled();
        expect(store.searchSessions("written")).toHaveLength(0);
        const before = readFileSync(original);
        await store.reconcile();
        await store.reconcile();
        expect(rebuild).not.toHaveBeenCalled();
        expect(insert).toHaveBeenCalledTimes(1);
        expect(insert.mock.calls[0][0].map(row => row.sessionId)).toEqual([OTHER]);
        expect(store.searchSessions("written", { projectRoot: PROJECT })).toHaveLength(1);
        expect(store.searchSessions("written", { projectRoot: `${PROJECT}/other` })).toHaveLength(0);
        expect(store.searchSessions("needle")).toHaveLength(1);
        expect(readFileSync(original)).toEqual(before);
        expect(readFileSync(lost, "utf8")).toBe(JSON.stringify(NEXT));
      } finally { store.closeSearchIndex(); }
    },
  );

  it.runIf(process.platform !== "win32")("drops a cached POSIX connection before inventorying its replacement", async () => {
    const aveDir = makeDir();
    const store = new Local({ aveDir });
    const db = join(aveDir, "search", "index.db");
    const replacement = new SessionSearchIndex(makeDir());
    try {
      await store.saveSession(ID, [ROW]);
      await store.saveSession(OTHER, [NEXT]);
      store.closeSearchIndex();
      expect(store.searchSessions("written")).toHaveLength(1);
      expect(replacement.open()).toBe(true);
      replacement.upsertSession({ sessionId: ID, sessionKind: "main", content: "replacement text", timestamp: "" });
      replacement.close();
      renameSync(replacement.getDbPath(), db);
      await store.reconcile();
      expect(store.searchSessions("replacement")).toHaveLength(1);
      expect(store.searchSessions("written")).toHaveLength(1);
      expect(store.searchSessions("needle")).toHaveLength(0);
    } finally { replacement.close(); store.closeSearchIndex(); }
  });

  it("bounds additions and re-inventories after each successful batch", async () => {
    const aveDir = makeDir();
    const store = new Local({ aveDir });
    try {
      await store.saveSession(ID, [ROW]);
      const text = JSON.stringify({ ...ROW, content: "x".repeat(264 * 1024) });
      for (let i = 0; i < 7; i++) writeFileSync(join(aveDir, "sessions", `${OTHER.slice(0, -1)}${i}.jsonl`), text);
      const scan = vi.spyOn(SessionSearchIndex.prototype, "sessionIdsAfter");
      const insert = vi.spyOn(SessionSearchIndex.prototype, "insertMissingSessions");
      await store.reconcile();
      expect(scan).toHaveBeenCalledTimes(3);
      expect(insert.mock.calls.map(([rows]) => rows.length)).toEqual([2, 2, 2]);
      await store.reconcile();
      expect(insert.mock.calls.map(([rows]) => rows.length)).toEqual([2, 2, 2, 1]);
    } finally { store.closeSearchIndex(); }
  });

  it("does not trust a partial page or reclassify an orphaned child as a main conversation", async () => {
    const aveDir = makeDir();
    const store = new Local({ aveDir });
    try {
      await store.saveSession(ID, [ROW]);
      const lost = join(aveDir, "sessions", `${OTHER}.jsonl`);
      writeFileSync(lost, JSON.stringify(NEXT));
      writeFileSync(join(aveDir, "sessions", `sub-agent-${OTHER}.jsonl`), JSON.stringify(NEXT));
      const scan = vi.spyOn(SessionSearchIndex.prototype, "sessionIdsAfter");
      const page = Array.from({ length: 128 }, (_, i) => [String(i + 1), ID]);
      scan.mockReturnValueOnce(page).mockReturnValueOnce([["128", OTHER]]);
      await expect(store.reconcile()).rejects.toThrow("cursor");
      expect(scan).toHaveBeenNthCalledWith(2, "128");
      expect(store.searchSessions("written")).toHaveLength(0);
      await store.reconcile();
      expect(store.searchSessions("written")).toHaveLength(1);
      expect(store.searchSessions("written")[0].sessionId).toBe(OTHER);
    } finally { store.closeSearchIndex(); }
  });

  it("does not publish a stale row after a foreground write", async () => {
    const aveDir = makeDir();
    const store = new Local({ aveDir });
    try {
      await store.saveSession(ID, [ROW]);
      writeFileSync(join(aveDir, "sessions", `${OTHER}.jsonl`), JSON.stringify(NEXT));
      const insert = SessionSearchIndex.prototype.insertMissingSessions;
      vi.spyOn(SessionSearchIndex.prototype, "insertMissingSessions").mockImplementationOnce(function(this: SessionSearchIndex, rows, current) {
        this.upsertSession({ sessionId: OTHER, sessionKind: "main", content: "newer text", timestamp: "" });
        insert.call(this, rows, current);
      });
      await expect(store.reconcile()).rejects.toThrow("Session index changed");
      expect(store.searchSessions("newer")).toHaveLength(1);
      expect(store.searchSessions("written")).toHaveLength(0);
    } finally { store.closeSearchIndex(); }
  });

  it.each(['{"projectRoot":5}', '{"projectRoot":"private","projectRoot":""}', '{'])(
    "does not expose an unverified project as an unscoped result", async sidecar => {
      const aveDir = makeDir();
      const store = new Local({ aveDir });
      try {
        await store.saveSession(ID, [ROW]);
        writeFileSync(join(aveDir, "sessions", `${OTHER}.jsonl`), JSON.stringify(NEXT));
        writeFileSync(join(aveDir, "sessions", `${OTHER}.meta.json`), sidecar);
        await store.reconcile();
        expect(store.searchSessions("written")).toHaveLength(0);
      } finally { store.closeSearchIndex(); }
    },
  );

  it("streams a missing large transcript without reading its body during repair", async () => {
    const aveDir = makeDir();
    const store = new Local({ aveDir });
    try {
      await store.saveSession(ID, [ROW]);
      const row = { ...NEXT, content: `${"x".repeat(600 * 1024)}hidden needle` };
      writeFileSync(join(aveDir, "sessions", `${OTHER}.jsonl`), `${JSON.stringify(row)}\n`);
      const insert = vi.spyOn(SessionSearchIndex.prototype, "insertMissingSessions");
      await store.reconcile();
      expect(insert.mock.calls[0][0]).toMatchObject([{ sessionId: OTHER, unavailable: true, content: "" }]);
      expect(await store.searchSessionsIncludingHistory("hidden needle")).toMatchObject([{ sessionId: OTHER }]);
    } finally { store.closeSearchIndex(); }
  });

  it("bounds synchronous decoding of dense and malformed files while retaining valid streamed hits", async () => {
    const aveDir = makeDir();
    const store = new Local({ aveDir });
    try {
      await store.saveSession(ID, [ROW]);
      const broken = "cccccccc-1111-4222-8333-444444444444";
      writeFileSync(join(aveDir, "sessions", `${OTHER}.jsonl`), `${"{}\n".repeat(3000)}${JSON.stringify(NEXT)}\n`);
      writeFileSync(join(aveDir, "sessions", `${broken}.jsonl`), "{\n".repeat(260_000));
      const insert = vi.spyOn(SessionSearchIndex.prototype, "insertMissingSessions");
      await store.reconcile();
      expect(insert.mock.calls[0][0]).toMatchObject([
        { unavailable: true, content: "" }, { unavailable: true, content: "" },
      ]);
      expect(await store.searchSessionsIncludingHistory("written")).toMatchObject([{ sessionId: OTHER }]);
      expect(await store.searchSessionsIncludingHistory("unanswered")).toEqual({ unanswered: "unavailable" });
    } finally { store.closeSearchIndex(); }
  });

  it("abandons a Windows repair if access is revoked between inventory and publication", async () => {
    let policy: SessionSearchIndexPolicy = "enabled";
    const aveDir = makeDir();
    const store = new Windows({ aveDir, getSearchIndexPolicy: () => policy });
    try {
      await store.saveSession(ID, [ROW]);
      writeFileSync(join(aveDir, "sessions", `${OTHER}.jsonl`), JSON.stringify(NEXT));
      await store.verifyOrRebuildSearchIndex();
      const read = SessionSearchIndex.prototype.sessionIdsAfter;
      vi.spyOn(SessionSearchIndex.prototype, "sessionIdsAfter").mockImplementation(function(this: SessionSearchIndex, cursor) {
        policy = "inactive";
        return read.call(this, cursor);
      });
      const insert = vi.spyOn(SessionSearchIndex.prototype, "insertMissingSessions");
      await expect(store.reconcile()).rejects.toThrow("authorization changed");
      expect(insert).not.toHaveBeenCalled();
    } finally { store.closeSearchIndex(); }
  });
});

describe("conversation search while conversations change", () => {
  const makeDir = useTempDirs("ave-search-changes-");
  const open: WindowsSessionRepository[] = [];
  let policy: SessionSearchIndexPolicy = "enabled-with-recovery";
  const live: Policy = () => policy;

  afterEach(async () => {
    for (const repository of open.splice(0)) {
      await repository.searchIndexIdle();
      for (const id of [ID, OTHER]) repository.endTurnJournal(id);
      repository.closeSearchIndex();
    }
    policy = "enabled-with-recovery";
    vi.restoreAllMocks();
  });

  async function indexed(refresh: (bootQuery?: symbol) => Promise<Policy> = async () => live, prepare?: Change["prepare"]) {
    const aveDir = makeDir();
    let check: typeof refresh = async () => live;
    const repository = new WindowsSessionRepository({ aveDir, refreshSearchIndexPolicy: query => check(query) });
    open.push(repository);
    await repository.saveSession(ID, [ROW]);
    await repository.saveSessionMetadata(ID, { projectRoot: PROJECT });
    await prepare?.(repository);
    await repository.searchIndexIdle();
    expect(await repository.searchSessionsWithCurrentPolicy("needle", { projectRoot: PROJECT })).toHaveLength(1);
    check = refresh;
    return { repository, aveDir, marker: join(aveDir, "sessions", ".search-repair.json") };
  }

  it("only retries excluded rows under fresh admission and resumes interactive reuse after repair", async () => {
    const aveDir = makeDir();
    const fresh = vi.fn(async () => live);
    const reuse = vi.fn(async () => live);
    const store = new WindowsSessionRepository({ aveDir, refreshSearchIndexPolicy: fresh, currentInteractiveSearchPolicy: reuse });
    open.push(store);
    const read = () => store.searchSessionsWithCurrentPolicy("needle", {}, undefined, new AbortController().signal, undefined, () => true);
    await store.saveSession(ID, [ROW]);
    await store.saveSession(OTHER, [ROW]);
    await store.searchIndexIdle();
    await store.verifyOrRebuildSearchIndex();
    expect(await read()).toHaveLength(2);
    expect(reuse).toHaveBeenCalledOnce();
    const path = join(aveDir, "sessions", `${ID}.meta.json`);
    writeFileSync(path, "{");
    await store.saveSession(ID, [ROW]);
    await store.searchIndexIdle();
    fresh.mockClear();
    expect(await read()).toMatchObject([{ sessionId: OTHER }]);
    writeFileSync(path, JSON.stringify({ projectRoot: PROJECT }));
    expect(await read()).toHaveLength(2);
    expect(fresh).toHaveBeenCalledTimes(2);
    expect(reuse).toHaveBeenCalledOnce();
    expect(await read()).toHaveLength(2);
    expect(reuse).toHaveBeenCalledTimes(2);
  });

  it("keeps an excluded project private after its sidecar disappears across an index discard", async () => {
    const { repository, aveDir, marker } = await indexed();
    const sidecar = join(aveDir, "sessions", `${ID}.meta.json`);
    writeFileSync(sidecar, "{");
    await repository.saveSession(ID, [NEXT]);
    await repository.saveSession(OTHER, [ROW]);
    await repository.searchIndexIdle();
    expect(await repository.searchSessionsWithCurrentPolicy("needle")).toMatchObject([{ sessionId: OTHER }]);
    expect(await repository.searchSessionsWithCurrentPolicy("written", { kind: "all" })).toEqual([]);
    expect(existsSync(marker)).toBe(true);
    policy = "paused";
    expect(await repository.searchSessionsWithCurrentPolicy("written")).toEqual({ unanswered: "off" });
    expect(existsSync(marker)).toBe(false);
    unlinkSync(sidecar);
    policy = "enabled-with-recovery";
    expect(await repository.searchSessionsWithCurrentPolicy("written", { projectRoot: "C:/other", includeUnscoped: true })).toEqual([]);
    expect(await repository.searchSessionsWithCurrentPolicy("needle")).toMatchObject([{ sessionId: OTHER }]);
    expect(existsSync(marker)).toBe(true);
    writeFileSync(sidecar, JSON.stringify({ projectRoot: PROJECT }));
    expect(await repository.searchSessionsWithCurrentPolicy("written", { projectRoot: "C:/other", includeUnscoped: true })).toEqual([]);
    expect(await repository.searchSessionsWithCurrentPolicy("written", { projectRoot: PROJECT })).toMatchObject([{ sessionId: ID }]);
    expect(existsSync(marker)).toBe(false);
  });

  it("rechecks the whole index if another marker replaces the excluded row's intent", async () => {
    const { repository, aveDir, marker } = await indexed();
    await repository.saveSession(OTHER, [ROW]);
    await repository.searchIndexIdle();
    const sidecar = join(aveDir, "sessions", `${ID}.meta.json`);
    writeFileSync(sidecar, "{");
    await repository.saveSession(ID, [NEXT]);
    await repository.searchIndexIdle();
    expect(existsSync(marker)).toBe(true);
    const rebuild = vi.spyOn(SessionSearchIndex.prototype, "writeRebuiltSessions");
    expect(await repository.searchSessionsWithCurrentPolicy("needle")).toMatchObject([{ sessionId: OTHER }]);
    expect(rebuild).not.toHaveBeenCalled();
    writeFileSync(join(aveDir, "sessions", `${OTHER}.meta.json`), JSON.stringify({ projectRoot: PROJECT }));
    writeFileSync(sidecar, JSON.stringify({ projectRoot: PROJECT }));
    unlinkSync(marker);
    writeFileSync(marker, "true");
    expect(await repository.searchSessionsWithCurrentPolicy("needle", { projectRoot: PROJECT })).toMatchObject([{ sessionId: OTHER }]);
    expect(rebuild).toHaveBeenCalledOnce();
    expect(existsSync(marker)).toBe(false);
  });

  function holdRename(marker = false) {
    const entered = deferred<string>();
    const release = deferred<void>();
    const replace = atomic.replaceUtf8FileAtomicIf;
    let held = false;
    vi.spyOn(atomic, "replaceUtf8FileAtomicIf").mockImplementation(async (path, body, canCommit, ...options) => {
      if (held || path.endsWith(".search-repair.json") !== marker) return replace(path, body, canCommit, ...options);
      held = true;
      expect(canCommit()).toBe(true);
      entered.resolve(path);
      await release.promise;
      return replace(path, body, canCommit, ...options);
    });
    return { entered: entered.promise, release: () => release.resolve() };
  }

  it.each(["ready", "abort", "timeout", "close", "scope"] as const)("wakes an interactive search after a write only while authorized: %s", async reason => {
    const { repository } = await indexed();
    const lock = holdRename(true);
    const write = repository.saveSession(ID, [NEXT]);
    await lock.entered;
    const abort = new AbortController();
    const resume = vi.fn(() => reason !== "scope");
    const admitted = vi.fn();
    const search = repository.searchSessionsWithCurrentPolicy("written meanwhile", {}, admitted, abort.signal, undefined, resume);
    try {
      if (reason === "abort") abort.abort();
      if (reason === "close") repository.closeSearchIndex();
      if (reason === "ready" || reason === "scope") lock.release();
      if (reason === "ready") expect(await search).toHaveLength(1);
      else expect(await search).toEqual(BUSY);
      expect(resume).toHaveBeenCalledTimes(reason === "ready" || reason === "scope" ? 1 : 0);
      expect(admitted).toHaveBeenCalledTimes(reason === "ready" ? 1 : 0);
    } finally {
      lock.release();
      await write;
    }
  });

  it("waiting for a writer does not consume the single retry for a superseded admission", async () => {
    const first = deferred<Policy>();
    const started = deferred<void>();
    const refresh = vi.fn(async () => live).mockImplementationOnce(() => {
      started.resolve();
      return first.promise;
    });
    const { repository } = await indexed(refresh);
    const lock = holdRename(true);
    const write = repository.saveSession(ID, [NEXT]);
    await lock.entered;
    const result = repository.searchSessionsWithCurrentPolicy("needle", {}, undefined, new AbortController().signal, undefined, () => true);
    lock.release();
    await write;
    await started.promise;
    await repository.saveSession(ID, [ROW]);
    first.resolve(live);
    expect(await result).toHaveLength(1);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("rechecks a revision that changed during admission once and never returns the old hit", async () => {
    const first = deferred<Policy>();
    const refresh = vi.fn(async () => live).mockReturnValueOnce(first.promise);
    const { repository } = await indexed(refresh);
    const resume = vi.fn(() => true);
    const result = repository.searchSessionsWithCurrentPolicy("needle", { projectRoot: PROJECT }, undefined,
      new AbortController().signal, undefined, resume);
    await repository.saveSession(ID, [NEXT]);
    first.resolve(live);
    expect(await result).toEqual([]);
    expect(resume).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("drops the boot claim on retry and stays busy when the second check also loses its revision", async () => {
    const first = deferred<Policy>();
    const second = deferred<Policy>();
    const started = deferred<void>();
    const refresh = vi.fn(async () => live).mockReturnValueOnce(first.promise).mockImplementationOnce(() => {
      started.resolve();
      return second.promise;
    });
    const { repository } = await indexed(refresh);
    const claimed = Symbol();
    const admitted = vi.fn();
    const result = repository.searchSessionsWithCurrentPolicy("needle", {}, admitted, new AbortController().signal, claimed, () => true);
    // Defer background projections so only this reader can request another check.
    await repository.saveSession(ID, [NEXT], "before-journal");
    first.resolve(live);
    await started.promise;
    await repository.saveSession(ID, [ROW], "before-journal");
    second.resolve(live);
    expect(await result).toEqual(BUSY);
    expect(admitted).not.toHaveBeenCalled();
    expect(refresh.mock.calls).toEqual([[claimed], [undefined]]);
  });

  it("shares a pending repair marker and keeps source writes and search behind it", async () => {
    const refresh = vi.fn(async () => live);
    const { repository, marker } = await indexed(refresh);
    const lock = holdRename(true);
    const first = repository.saveSession(ID, [NEXT]);
    expect(await lock.entered).toBe(marker);
    const second = repository.saveSession(OTHER, [NEXT]);
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(existsSync(marker)).toBe(false);
      expect(repository.hasSessionTranscript(OTHER)).toBe(false);
      expect(await repository.searchSessionsWithCurrentPolicy("needle")).toEqual(BUSY);
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      lock.release();
    }
    await Promise.all([first, second]);
    await repository.searchIndexIdle();
    expect(await repository.searchSessionsWithCurrentPolicy("written meanwhile")).toHaveLength(2);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(existsSync(marker)).toBe(false);
  });

  it("fails before source mutation on a refused marker and allows a fresh write", async () => {
    const { repository, marker } = await indexed();
    vi.spyOn(atomic, "replaceUtf8FileAtomicIf").mockResolvedValueOnce(false);
    await expect(repository.saveSession(OTHER, [NEXT])).rejects.toThrow("search repair marker");
    expect(repository.hasSessionTranscript(OTHER)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    await repository.saveSession(OTHER, [NEXT]);
    await repository.searchIndexIdle();
    expect(await repository.searchSessionsWithCurrentPolicy("written meanwhile")).toHaveLength(1);
  });

  it("does not retire a replacement journal after waiting for the repair marker", async () => {
    const { repository, aveDir } = await indexed();
    const path = journal.turnInflightPath(join(aveDir, "sessions"), ID);
    await journal.writeTurnInflightRecord(path, { v: 1, startedAt: 1000 });
    const lock = holdRename(true);
    const pending = repository.clearTurnJournal(ID);
    await lock.entered;
    try {
      await journal.writeTurnInflightRecord(path, { v: 1, startedAt: 2000, partial: PARTIAL });
    } finally {
      lock.release();
    }
    await pending;
    expect(journal.parseTurnInflightRecord(readFileSync(path, "utf8"))?.startedAt).toBe(2000);
  });

  it("keeps search busy and detaches a new sidecar when its project is removed and re-added during a retry", async () => {
    const { repository } = await indexed();
    const lock = holdRename();
    const write = repository.saveSessionMetadata(OTHER, { projectRoot: PROJECT, title: "new" });
    await lock.entered;
    try {
      expect(await repository.searchSessionsWithCurrentPolicy("needle")).toEqual(BUSY);
      await repository.detachSessionsFromProject(PROJECT);
      repository.allowProjectRoot(PROJECT);
    } finally {
      lock.release();
    }
    await write;
    const saved = metadataIfReadable(repository.readSessionMetadataStrict(OTHER));
    expect(saved?.title).toBe("new");
    expect(saved?.projectRoot).toBeUndefined();
    await repository.searchIndexIdle();
    expect(await repository.searchSessionsWithCurrentPolicy("needle", { projectRoot: PROJECT })).toHaveLength(0);
  });

  it("does not apply a stale detach plan to a later file while an earlier rename waits", async () => {
    const { repository, aveDir } = await indexed();
    await repository.saveSessionMetadata(OTHER, { projectRoot: PROJECT, title: "previous" });
    await repository.searchIndexIdle();
    const lock = holdRename();
    const removal = repository.detachSessionsFromProject(PROJECT);
    await lock.entered;
    try {
      expect(await repository.searchSessionsWithCurrentPolicy("needle")).toEqual(BUSY);
      const path = join(aveDir, "sessions", `${OTHER}.meta.json`);
      writeFileSync(path, JSON.stringify({ projectRoot: PROJECT, title: "replacement" }));
    } finally {
      lock.release();
    }
    await expect(removal).rejects.toThrow("Session source changed during replacement");
    expect(metadataIfReadable(repository.readSessionMetadataStrict(OTHER))?.title).toBe("replacement");
    expect(await repository.detachSessionsFromProject(PROJECT)).toBe(1);
    expect(metadataIfReadable(repository.readSessionMetadataStrict(OTHER))?.title).toBe("replacement");
    expect(metadataIfReadable(repository.readSessionMetadataStrict(OTHER))?.projectRoot).toBeUndefined();
  });

  it("does not overwrite a checkpoint replaced while waiting for a retry", async () => {
    const { repository } = await indexed();
    const lock = holdRename();
    const write = repository.saveCheckpointSnapshot(ID, 1, [ROW]);
    const path = await lock.entered;
    try {
      expect(await repository.searchSessionsWithCurrentPolicy("needle")).toEqual(BUSY);
      writeFileSync(path, `${JSON.stringify(NEXT)}\n`);
    } finally {
      lock.release();
    }
    await expect(write).rejects.toThrow("Session source changed during replacement");
    expect(repository.loadCheckpointSnapshot(ID, 1)).toEqual([NEXT]);
  });

  it("avoids native work for short or cancelled requests and still checks the next search", async () => {
    const refresh = vi.fn(async () => live);
    const { repository } = await indexed(refresh);
    const onAdmission = vi.fn();
    for (const query of ["", " 가 ", "🧪"]) {
      expect(await repository.searchSessionsWithCurrentPolicy(query, {}, onAdmission)).toEqual([]);
    }
    expect(await repository.searchSessionsWithCurrentPolicy("needle", {}, onAdmission, AbortSignal.abort())).toEqual(BUSY);
    expect(refresh).not.toHaveBeenCalled();
    expect(onAdmission).not.toHaveBeenCalled();
    expect(await repository.searchSessionsWithCurrentPolicy("ne", {}, onAdmission)).toHaveLength(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onAdmission).toHaveBeenCalledTimes(1);
  });

  it("checks a later search separately while a boot waiter validates its answer", async () => {
    const held = deferred<Policy>();
    const refresh = vi.fn(async (): Promise<Policy> => () => "inactive").mockReturnValueOnce(held.promise);
    const { repository } = await indexed(refresh);
    const first = repository.searchSessionsWithCurrentPolicy("needle", {}, undefined, undefined, Symbol());
    const later = repository.searchSessionsWithCurrentPolicy("needle");
    held.resolve(live);
    expect(await first).toHaveLength(1);
    expect(await later).toEqual({ unanswered: "unavailable" });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it.each(CHANGES)("does not answer from before the change when $name during the check", async ({ prepare, apply, after }) => {
    const held = deferred<Policy>();
    const refresh = vi.fn(async () => live).mockReturnValueOnce(held.promise);
    const { repository } = await indexed(refresh, prepare);
    const search = repository.searchSessionsWithCurrentPolicy("needle", { projectRoot: PROJECT });
    await apply(repository);
    held.resolve(live);
    expect(await search).toEqual(BUSY);
    await repository.searchIndexIdle();
    expect(await repository.searchSessionsWithCurrentPolicy("needle", { projectRoot: PROJECT })).toHaveLength(after);
  });

  it.each(CHANGES)("withdraws a finished answer when $name before it is shown", async ({ prepare, apply }) => {
    const { repository } = await indexed(undefined, prepare);
    let assertLive: (() => void) | undefined;
    expect(await repository.searchSessionsWithCurrentPolicy("needle", { projectRoot: PROJECT }, assert => { assertLive = assert; })).toHaveLength(1);
    expect(assertLive).not.toThrow();
    await apply(repository);
    expect(assertLive).toThrow("Session search authorization changed");
  });

  it.each([["turned off", "paused", { unanswered: "off" }], ["no longer usable", "inactive", { unanswered: "unavailable" }]] as const)(
    "says so, and withdraws a finished answer, when the index is %s", async (_name, next, answer) => {
      const { repository } = await indexed();
      let assertLive: (() => void) | undefined;
      await repository.searchSessionsWithCurrentPolicy("needle", {}, assert => { assertLive = assert; });
      policy = next;
      expect(assertLive).toThrow("Session search authorization changed");
      expect(await repository.searchSessionsWithCurrentPolicy("needle")).toEqual(answer);
    });

  it("does not read while a message is still being written", async () => {
    const { repository } = await indexed();
    const writing = deferred<void>();
    const append = journal.appendJsonlRecords;
    const started = deferred<void>();
    vi.spyOn(journal, "appendJsonlRecords").mockImplementationOnce(async (...args) => {
      started.resolve();
      await writing.promise;
      return append(...args);
    });
    const progress = repository.appendSessionProgress(ID, [ROW, NEXT]);
    await started.promise;
    expect(await repository.searchSessionsWithCurrentPolicy("needle")).toEqual(BUSY);
    writing.resolve();
    await progress;
    expect(await repository.searchSessionsWithCurrentPolicy("written meanwhile")).toHaveLength(1);
  });

  it("answers from a rebuilt index after the index file was replaced", async () => {
    const { repository, aveDir } = await indexed();
    await repository.saveSession(OTHER, [{ role: "user", content: "needle elsewhere" }]);
    await repository.searchIndexIdle();
    unlinkSync(join(aveDir, "search", "index.db"));
    await repository.touchSessionTranscript(ID, { bump: true });
    expect(await repository.searchSessionsWithCurrentPolicy("needle")).toHaveLength(2);
  });

  it.each(["normal", "interrupted"] as const)("repairs a replaced index before retiring a save marker (%s)", async mode => {
    const { repository, aveDir, marker } = await indexed();
    await repository.saveSession(OTHER, [NEXT]);
    await repository.searchIndexIdle();
    expect(await repository.searchSessionsWithCurrentPolicy("written meanwhile")).toHaveLength(1);

    // A populated older database passes a simple row count check.
    const replacement = new SessionSearchIndex(aveDir);
    renameSync(replacement.getDbPath(), join(aveDir, "original.db"));
    expect(replacement.open()).toBe(true);
    try {
      replacement.upsertSession({ sessionId: OTHER, content: "obsolete body", sessionKind: "main", timestamp: "2025-01-01" });
      expect(replacement.rowCount()).toBe(1);
    } finally {
      replacement.close();
    }

    if (mode === "interrupted") {
      vi.spyOn(SessionSearchIndex.prototype, "writeRebuiltSessions").mockImplementationOnce(() => { throw new Error("interrupted"); });
    }
    await repository.saveSession(ID, [ROW]);
    await repository.searchIndexIdle();
    expect(existsSync(marker)).toBe(mode === "interrupted");
    expect(await repository.searchSessionsWithCurrentPolicy("needle")).toHaveLength(1);
    expect(await repository.searchSessionsWithCurrentPolicy("written meanwhile")).toHaveLength(1);
    expect(await repository.searchSessionsWithCurrentPolicy("obsolete body")).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });

  it("projects accepted input, the answer, and its summary under one check after the journal closes", async () => {
    const refresh = vi.fn(async () => live);
    const { repository, marker } = await indexed(refresh);
    await repository.saveSession(ID, [ROW], "before-journal");
    await repository.beginTurnJournal(ID, 1000);
    await repository.saveSession(ID, [ROW, NEXT]);
    await repository.saveSession(ID, [ROW, { ...NEXT, meta: { ...NEXT.meta, turnSummary: { costUsd: 0.1 } } }]);
    await repository.searchIndexIdle();
    const beforeClose = refresh.mock.calls.length;
    repository.endTurnJournal(ID);
    await repository.clearTurnJournal(ID);
    await repository.searchIndexIdle();
    expect([beforeClose, refresh.mock.calls.length]).toEqual([0, 1]);
    expect(existsSync(marker)).toBe(false);
    expect(await repository.searchSessionsWithCurrentPolicy("written meanwhile")).toHaveLength(1);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("reads an accepted input before the journal opens and a later answer while it is live, under fresh policy", async () => {
    const refresh = vi.fn(async () => live);
    const { repository, marker } = await indexed(refresh);
    await repository.saveSession(ID, [NEXT], "before-journal");
    expect(repository.loadSession(ID)).toEqual([NEXT]);
    expect(existsSync(marker)).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
    expect(await repository.searchSessionsWithCurrentPolicy("written meanwhile")).toHaveLength(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    await repository.beginTurnJournal(ID, 1000);
    await repository.saveSession(ID, [ROW]);
    expect(refresh).toHaveBeenCalledTimes(1);
    policy = "inactive";
    expect(await repository.searchSessionsWithCurrentPolicy("needle")).toEqual({ unanswered: "unavailable" });
    expect(existsSync(marker)).toBe(true);
    policy = "enabled-with-recovery";
    expect(await repository.searchSessionsWithCurrentPolicy("needle")).toHaveLength(1);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("retains accepted input and releases journal ownership when the journal write is refused", async () => {
    const refresh = vi.fn(async () => live);
    const { repository, aveDir } = await indexed(refresh);
    await repository.saveSession(ID, [NEXT], "before-journal");
    vi.spyOn(journal, "writeTurnInflightRecord").mockRejectedValueOnce(new Error("refused"));
    await expect(repository.beginTurnJournal(ID, 1000)).rejects.toThrow("refused");
    expect(liveTurnJournals.has(journal.turnInflightPath(join(aveDir, "sessions"), ID))).toBe(false);
    expect(await repository.searchSessionsWithCurrentPolicy("written meanwhile")).toHaveLength(1);
    await repository.saveSession(ID, [ROW]);
    await repository.searchIndexIdle();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("recovers accepted input after a crash before the journal opens without trusting old search rows", async () => {
    const { repository, aveDir, marker } = await indexed();
    await repository.saveSession(ID, [NEXT], "before-journal");
    repository.closeSearchIndex();
    const restarted = new WindowsSessionRepository({ aveDir, refreshSearchIndexPolicy: async () => live });
    open.push(restarted);
    expect(existsSync(marker)).toBe(true);
    expect(await restarted.searchSessionsWithCurrentPolicy("needle")).toEqual([]);
    expect(await restarted.searchSessionsWithCurrentPolicy("written meanwhile", { projectRoot: PROJECT })).toHaveLength(1);
    expect(existsSync(marker)).toBe(false);
  });

  it("answers while a running answer saves its partial text during every check", async () => {
    let check = 0;
    const rebuild = vi.spyOn(SessionSearchIndex.prototype, "writeRebuiltSessions");
    const { repository, marker } = await indexed(async () => {
      check += 1;
      await repository.writeTurnPartial(ID, 1000, { ...PARTIAL, content: `half an answer ${check}` });
      return live;
    }, async r => { await r.beginTurnJournal(ID, 1000); await r.writeTurnPartial(ID, 1000, PARTIAL); });
    rebuild.mockClear();
    let assertLive: (() => void) | undefined;
    expect(await repository.searchSessionsWithCurrentPolicy("needle", {}, assert => { assertLive = assert; })).toHaveLength(1);
    await repository.writeTurnPartial(ID, 1000, PARTIAL);
    expect(assertLive).not.toThrow();
    expect(await repository.searchSessionsWithCurrentPolicy("half an answer")).toEqual([]);
    expect(rebuild).not.toHaveBeenCalled();
    // The text of the running answer is still owed to the index if the process ends here.
    expect(existsSync(marker)).toBe(true);
  });

  it("counts a partial save as a change when its turn is over", async () => {
    const { repository } = await indexed();
    let assertLive: (() => void) | undefined;
    await repository.searchSessionsWithCurrentPolicy("needle", {}, assert => { assertLive = assert; });
    await repository.writeTurnPartial(ID, 1000, PARTIAL);
    expect(assertLive).toThrow("Session search authorization changed");
    expect(await repository.searchSessionsWithCurrentPolicy("half an answer")).toHaveLength(1);
  });

  it("counts a partial save as a change when its turn ends before the write does", async () => {
    const { repository, marker } = await indexed(undefined, r => r.beginTurnJournal(ID, 1000));
    const landing = deferred<void>();
    const write = journal.writeTurnInflightRecord;
    vi.spyOn(journal, "writeTurnInflightRecord").mockImplementationOnce(async (...args) => {
      await landing.promise;
      await write(...args);
    });
    const partial = repository.writeTurnPartial(ID, 1000, PARTIAL);
    repository.endTurnJournal(ID);
    expect(await repository.searchSessionsWithCurrentPolicy("half an answer")).toEqual([]);
    expect(existsSync(marker)).toBe(true);
    landing.resolve();
    await partial;
    expect(await repository.searchSessionsWithCurrentPolicy("half an answer")).toHaveLength(1);
  });

  it("still repairs an index left behind by an earlier process when a partial save comes first", async () => {
    const { repository: earlier, aveDir } = await indexed();
    const held = deferred<Policy>();
    const crashed = new WindowsSessionRepository({ aveDir, refreshSearchIndexPolicy: () => held.promise });
    await crashed.appendSessionProgress(ID, [ROW, NEXT]);
    earlier.closeSearchIndex();
    const restarted = new WindowsSessionRepository({ aveDir, refreshSearchIndexPolicy: async () => live });
    open.push(restarted);
    await restarted.beginTurnJournal(ID, 1000);
    await restarted.writeTurnPartial(ID, 1000, PARTIAL);
    expect(await restarted.searchSessionsWithCurrentPolicy("written meanwhile")).toHaveLength(1);
  });

  describe("without rebuilding the whole index", () => {
    const streaming = async (r: WindowsSessionRepository) => {
      await r.beginTurnJournal(ID, 1000);
      await r.writeTurnPartial(ID, 1000, PARTIAL);
    };

    async function watched(prepare?: Change["prepare"]) {
      const refresh = vi.fn(async () => live);
      const { repository, marker } = await indexed(refresh, prepare);
      const rebuild = vi.spyOn(SessionSearchIndex.prototype, "writeRebuiltSessions");
      refresh.mockClear();
      return { repository, marker, refresh, rebuild };
    }

    it("indexes another conversation that is saved while an answer streams", async () => {
      const { repository, marker, rebuild } = await watched(streaming);
      for (const word of ["first", "second", "third"]) {
        await repository.saveSession(OTHER, [{ role: "user", content: `${word} version` }]);
        await repository.searchIndexIdle();
        await repository.writeTurnPartial(ID, 1000, { ...PARTIAL, content: word });
        expect(await repository.searchSessionsWithCurrentPolicy(`${word} version`)).toHaveLength(1);
      }
      expect(rebuild).not.toHaveBeenCalled();
      expect(existsSync(marker)).toBe(true);
    });

    it("finds the rows of each tool round, and starts no check of its own for them", async () => {
      const { repository, refresh, rebuild } = await watched(streaming);
      const rows: unknown[] = [ROW];
      for (const [round, word] of ["first", "second", "third"].entries()) {
        rows.push({ role: "assistant", content: `${word} result`, meta: { messageId: `round-${round}` } });
        await repository.appendSessionProgress(ID, [...rows]);
        expect(refresh).toHaveBeenCalledTimes(round);
        expect(await repository.searchSessionsWithCurrentPolicy(`${word} result`)).toHaveLength(1);
      }
      expect(rebuild).not.toHaveBeenCalled();
    });

    it("finds a round whose first check was void", async () => {
      const held = deferred<Policy>();
      const { repository, refresh, rebuild } = await watched();
      refresh.mockReturnValueOnce(held.promise);
      const search = repository.searchSessionsWithCurrentPolicy("needle");
      await repository.appendSessionProgress(ID, [ROW, NEXT]);
      held.resolve(live);
      expect(await search).toEqual(BUSY);
      expect(await repository.searchSessionsWithCurrentPolicy("written meanwhile")).toHaveLength(1);
      expect(rebuild).not.toHaveBeenCalled();
    });

    it("finds the answer of a turn that ended unsaved, and drops it when it is discarded", async () => {
      const { repository, marker, rebuild } = await watched(streaming);
      repository.endTurnJournal(ID);
      expect(await repository.searchSessionsWithCurrentPolicy("half an answer")).toHaveLength(1);
      await repository.clearTurnJournal(ID);
      expect(await repository.searchSessionsWithCurrentPolicy("half an answer")).toEqual([]);
      expect(rebuild).not.toHaveBeenCalled();
      expect(existsSync(marker)).toBe(false);
    });
  });

  it("repairs the whole index after a crash while an answer streamed", async () => {
    const { repository: crashed, aveDir } = await indexed(undefined, async r => {
      await r.beginTurnJournal(ID, 1000);
      await r.writeTurnPartial(ID, 1000, PARTIAL);
    });
    await crashed.appendSessionProgress(ID, [ROW, { role: "user", content: "last question", meta: { messageId: "row-3" } }]);
    // Turns are registered for the whole process, so this one has to be dropped by hand to stand for a crash.
    liveTurnJournals.clear();
    const restarted = new WindowsSessionRepository({ aveDir, refreshSearchIndexPolicy: async () => live });
    open.push(restarted);
    const rebuild = vi.spyOn(SessionSearchIndex.prototype, "writeRebuiltSessions");
    await restarted.saveSession(OTHER, [NEXT]);
    await restarted.searchIndexIdle();
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(await restarted.searchSessionsWithCurrentPolicy("last question")).toHaveLength(1);
    expect(await restarted.searchSessionsWithCurrentPolicy("half an answer")).toHaveLength(1);
  });
});
