// A turn writes its search row once, when its journal closes. No search may miss a save, and no crash may lose one.
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { deferred } from "../../__tests__/support/deferred.js";
import { useTempDirs } from "../../__tests__/test-helpers.js";
import * as journal from "../session-turn-journal.js";
import * as atomic from "../../lib/atomic-file.js";
import { liveTurnJournals, SessionRepository } from "../session-repository.js";
import { SessionSearchIndex } from "../session-search-index.js";

const ID = "aaaaaaaa-1111-4222-8333-444444444444";
const OTHER = "bbbbbbbb-1111-4222-8333-444444444444";
const OLD = { role: "user", content: "needle in the old text", meta: { messageId: "row-1" } };
const NEW = { role: "user", content: "accepted question", meta: { messageId: "row-2" } };

const ANSWER = { role: "assistant", content: "the finished answer", meta: { messageId: "row-3" } };

describe("search rows of a running turn", () => {
  const makeDir = useTempDirs("ave-owed-search-");
  let upserts: MockInstance<SessionSearchIndex["upsertSessionAdmitted"]>;
  let aveDir: string;
  let sessions: SessionRepository;
  let marker: string;

  beforeEach(async () => {
    aveDir = makeDir();
    mkdirSync(join(aveDir, "sessions"), { recursive: true });
    marker = join(aveDir, "sessions", ".search-repair.json");
    sessions = new SessionRepository({ aveDir });
    await sessions.verifyOrRebuildSearchIndex();
    await sessions.saveSession(ID, [OLD]);
    upserts = vi.spyOn(SessionSearchIndex.prototype, "upsertSessionAdmitted");
  });
  afterEach(() => {
    for (const id of [ID, OTHER]) while (liveTurnJournals.has(journal.turnInflightPath(join(aveDir, "sessions"), id))) sessions.endTurnJournal(id);
    sessions.closeSearchIndex();
    vi.restoreAllMocks();
  });

  async function accept(id = ID): Promise<void> {
    await sessions.saveSession(id, [NEW], "before-journal");
    await sessions.beginTurnJournal(id, 1000);
  }
  async function finish(id = ID): Promise<void> {
    sessions.endTurnJournal(id);
    await sessions.clearTurnJournal(id);
    await nextTick();
  }

  const named = (): string[] => (JSON.parse(readFileSync(marker, "utf8")) as { owed: string[] }).owed;
  /** The process that ran the turn is gone, and with it the turn's claim on its journal. */
  const dieWithin = (id: string) => liveTurnJournals.delete(journal.turnInflightPath(join(aveDir, "sessions"), id));
  async function restart(check: (restarted: SessionRepository) => void): Promise<void> {
    const restarted = new SessionRepository({ aveDir });
    try {
      await restarted.verifyOrRebuildSearchIndex();
      check(restarted);
    } finally {
      restarted.closeSearchIndex();
    }
  }

  it("writes one row for a turn, after its journal closed", async () => {
    await accept();
    await sessions.saveSession(ID, [NEW, ANSWER]);
    await sessions.saveSessionMetadata(ID, { projectRoot: "/example/one" });
    await sessions.saveSession(ID, [NEW, ANSWER]);
    expect(upserts).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(true);

    await finish();
    expect(upserts).toHaveBeenCalledOnce();
    expect(existsSync(marker)).toBe(false);
    expect(sessions.searchSessions("finished", { projectRoot: "/example/one" })).toHaveLength(1);
    expect(sessions.searchSessions("needle")).toEqual([]);
  });

  it("brings the row up to date for a search during the turn, once for each change", async () => {
    await accept();
    expect(sessions.searchSessions("accepted")).toHaveLength(1);
    expect(sessions.searchSessions("accepted")).toHaveLength(1);
    expect(upserts).toHaveBeenCalledOnce();
    // The turn still appends, so a crash from here must rebuild.
    expect(existsSync(marker)).toBe(true);

    await sessions.appendSessionProgress(ID, [NEW, ANSWER]);
    expect(sessions.searchSessions("finished")).toHaveLength(1);
    await finish();
    expect(existsSync(marker)).toBe(false);
  });

  it("follows a metadata change during the turn in the next search", async () => {
    await sessions.saveSessionMetadata(ID, { projectRoot: "/example/one" });
    await accept();
    expect(sessions.searchSessions("accepted", { projectRoot: "/example/one" })).toHaveLength(1);
    await sessions.saveSessionMetadata(ID, { projectRoot: "/example/two" });
    expect(sessions.searchSessions("accepted", { projectRoot: "/example/one" })).toEqual([]);
    expect(sessions.searchSessions("accepted", { projectRoot: "/example/two" })).toHaveLength(1);
  });

  it("finds everything the turn saved after the app ended within it", async () => {
    await accept();
    expect(sessions.searchSessions("accepted")).toHaveLength(1);
    await sessions.appendSessionProgress(ID, [NEW, ANSWER]);
    dieWithin(ID);
    const restarted = new SessionRepository({ aveDir });
    try {
      await restarted.verifyOrRebuildSearchIndex();
      expect(restarted.searchSessions("finished")).toHaveLength(1);
      expect(restarted.searchSessions("needle")).toEqual([]);
      expect(existsSync(marker)).toBe(false);
    } finally {
      restarted.closeSearchIndex();
    }
  });

  it("writes the row when the index closes before the ended turn's row was written", async () => {
    await accept();
    sessions.endTurnJournal(ID);
    await sessions.clearTurnJournal(ID);
    sessions.closeSearchIndex();
    expect(upserts).toHaveBeenCalledOnce();
    expect(existsSync(marker)).toBe(false);
  });

  it("writes the row of a turn that handed over when the turn after it ends", async () => {
    await accept();
    await sessions.beginTurnJournal(ID, 2000);
    await sessions.saveSession(ID, [NEW, ANSWER]);
    await finish();
    expect(upserts).not.toHaveBeenCalled();
    expect(sessions.searchSessions("finished")).toHaveLength(1);
    await finish();
    expect(upserts).toHaveBeenCalledTimes(2);
    expect(existsSync(marker)).toBe(false);
  });

  it("writes the row when the journal could not be opened", async () => {
    vi.spyOn(journal, "writeTurnInflightRecord").mockRejectedValueOnce(new Error("refused"));
    await expect(accept()).rejects.toThrow("refused");
    await nextTick();
    expect(upserts).toHaveBeenCalledOnce();
    expect(existsSync(marker)).toBe(false);
    await sessions.saveSession(ID, [NEW, ANSWER]);
    expect(upserts).toHaveBeenCalledTimes(2);
  });

  it("keeps the marker while another conversation's save is still being written", async () => {
    const release = deferred<void>();
    const entered = deferred<void>();
    const write = atomic.writeUtf8FileAtomic;
    vi.spyOn(atomic, "writeUtf8FileAtomic").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return write(...args);
    });
    const pending = sessions.saveSession(OTHER, [NEW], "before-journal");
    await entered.promise;
    await accept();
    await finish();
    expect(existsSync(marker)).toBe(true);
    // A whole rebuild that ends now has not read the pending save either.
    await sessions.verifyOrRebuildSearchIndex();
    expect(existsSync(marker)).toBe(true);
    release.resolve();
    await pending;
    expect(sessions.searchSessions("accepted")).toHaveLength(2);
    expect(existsSync(marker)).toBe(false);
  });

  it("does not bring back a conversation deleted before its row was written", async () => {
    await sessions.saveSession(ID, [NEW], "before-journal");
    await sessions.deleteSession(ID);
    expect(existsSync(marker)).toBe(false);
    expect(sessions.searchSessions("accepted")).toEqual([]);
  });

  it("names the owed conversations in the marker and drops each when its row is written", async () => {
    await accept();
    await accept(OTHER);
    expect(named().sort()).toEqual([ID, OTHER].sort());
    await finish(ID);
    await vi.waitFor(() => expect(named()).toEqual([OTHER]));
    // Its next turn names it again, whatever a write of the shorter list is doing.
    const again = accept(ID);
    await finish(OTHER);
    await again;
    await vi.waitFor(() => expect(named()).toEqual([ID]));
    await finish(ID);
    expect(existsSync(marker)).toBe(false);
  });

  it("brings only the interrupted conversations up to date at the next start", async () => {
    for (let i = 0; i < 20; i++) await sessions.saveSession(`cccccccc-1111-4222-8333-${String(i).padStart(12, "0")}`, [OLD]);
    await accept();
    await accept(OTHER);
    dieWithin(ID);
    dieWithin(OTHER);
    upserts.mockClear();
    const rebuild = vi.spyOn(SessionSearchIndex.prototype, "writeRebuiltSessions");
    await restart((restarted) => {
      expect(upserts.mock.calls.map(([row]) => row.sessionId).sort()).toEqual([ID, OTHER].sort());
      expect(rebuild).not.toHaveBeenCalled();
      expect(existsSync(marker)).toBe(false);
      expect(restarted.searchSessions("accepted")).toHaveLength(2);
      expect(restarted.searchSessions("needle")).toHaveLength(20);
    });
  });

  it("leaves no row for an interrupted conversation whose file is gone at the next start", async () => {
    await accept();
    dieWithin(ID);
    rmSync(join(aveDir, "sessions", `${ID}.jsonl`));
    await restart((restarted) => {
      expect(restarted.searchSessions("needle")).toEqual([]);
      expect(restarted.searchSessions("accepted")).toEqual([]);
      expect(existsSync(marker)).toBe(false);
    });
  });

  it("tries again at each start until the row is written, without a rebuild", async () => {
    await accept();
    dieWithin(ID);
    const rebuild = vi.spyOn(SessionSearchIndex.prototype, "writeRebuiltSessions");
    // The first start ends before the row is written.
    upserts.mockReturnValueOnce(false);
    await new SessionRepository({ aveDir }).verifyOrRebuildSearchIndex();
    expect(named()).toEqual([ID]);
    await restart((restarted) => expect(restarted.searchSessions("accepted")).toHaveLength(1));
    expect(existsSync(marker)).toBe(false);
    expect(rebuild).not.toHaveBeenCalled();
  });

  it.each([["without names", "true"], ["that cannot be read", "{\"owed\":["], ["with a name that is no conversation", "{\"owed\":[\"../x\"]}"]])(
    "rebuilds the whole index for a marker %s, again after a rebuild that did not finish", async (_case, body) => {
      writeFileSync(marker, body);
      const rebuild = vi.spyOn(SessionSearchIndex.prototype, "writeRebuiltSessions");
      rebuild.mockImplementationOnce(() => { throw new Error("killed"); });
      const interrupted = new SessionRepository({ aveDir });
      await expect(interrupted.verifyOrRebuildSearchIndex()).rejects.toThrow("killed");
      // Only a rebuild may end this marker: a turn neither removes it nor puts its own name in its place.
      await interrupted.saveSession(OTHER, [NEW], "before-journal");
      expect(readFileSync(marker, "utf8")).toBe(body);
      interrupted.closeSearchIndex();
      expect(readFileSync(marker, "utf8")).toBe(body);
      await restart((restarted) => {
        expect(rebuild).toHaveBeenCalledTimes(2);
        expect(restarted.searchSessions("needle")).toHaveLength(1);
        expect(restarted.searchSessions("accepted")).toHaveLength(1);
      });
      expect(existsSync(marker)).toBe(false);
    });

  it("rebuilds the whole index when the interrupted run's index is gone too", async () => {
    await sessions.saveSession(OTHER, [OLD]);
    await accept();
    dieWithin(ID);
    new SessionSearchIndex(aveDir).discard();
    // The names no longer say enough: a start that dies in the rebuild must rebuild again, also after later saves.
    vi.spyOn(SessionSearchIndex.prototype, "writeRebuiltSessions").mockImplementationOnce(() => { throw new Error("killed"); });
    const interrupted = new SessionRepository({ aveDir });
    await expect(interrupted.verifyOrRebuildSearchIndex()).rejects.toThrow("killed");
    await interrupted.saveSession("dddddddd-1111-4222-8333-444444444444", [ANSWER]);
    interrupted.closeSearchIndex();
    await restart((restarted) => {
      expect(restarted.searchSessions("needle")).toHaveLength(1);
      expect(restarted.searchSessions("accepted")).toHaveLength(1);
    });
  });

  it("goes on with the names of running turns after a whole rebuild", async () => {
    await accept();
    writeFileSync(marker, "true");
    new SessionSearchIndex(aveDir).discard();
    await sessions.verifyOrRebuildSearchIndex();
    await vi.waitFor(() => expect(named()).toEqual([ID]));
    await finish();
    expect(existsSync(marker)).toBe(false);
  });

  it("indexes with the save in a store whose index boot does not check, where a marker would be left unread", async () => {
    const unchecked = new SessionRepository({ aveDir: makeDir() });
    await unchecked.saveSession(ID, [NEW], "before-journal");
    expect(upserts).toHaveBeenCalledOnce();
    expect(unchecked.searchSessions("accepted")).toHaveLength(1);
    unchecked.closeSearchIndex();
  });

  it("indexes with the save when the marker cannot be written", async () => {
    vi.spyOn(atomic, "replaceUtf8FileAtomicIf").mockRejectedValueOnce(new Error("disk full"));
    await sessions.saveSession(ID, [NEW], "before-journal");
    expect(upserts).toHaveBeenCalledOnce();
    expect(existsSync(marker)).toBe(false);
  });
});
