// A turn writes its search row once, when its journal closes. No search may miss a save, and no crash may lose one.
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { existsSync, mkdirSync } from "node:fs";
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
    // The process that ran the turn is gone, and with it the turn's claim on the journal.
    journal.removeTurnInflightRecord(journal.turnInflightPath(join(aveDir, "sessions"), ID));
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

  it("keeps the marker of an unfinished rebuild and of a row that could not be written", async () => {
    await accept();
    upserts.mockReturnValueOnce(false);
    await finish();
    expect(existsSync(marker)).toBe(true);
    // As after a boot check that could not rebuild: only a rebuild may remove a marker this run did not write.
    const restarted = new SessionRepository({ aveDir });
    vi.spyOn(SessionSearchIndex.prototype, "writeRebuiltSessions").mockImplementationOnce(() => { throw new Error("busy"); });
    await expect(restarted.verifyOrRebuildSearchIndex()).rejects.toThrow("busy");
    await restarted.saveSession(OTHER, [NEW], "before-journal");
    restarted.closeSearchIndex();
    expect(existsSync(marker)).toBe(true);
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
