// A save before the turn's journal writes its search row later. No search may miss it, and no crash may lose it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { deferred } from "../../__tests__/support/deferred.js";
import { useTempDirs } from "../../__tests__/test-helpers.js";
import * as atomic from "../../lib/atomic-file.js";
import { SessionRepository } from "../session-repository.js";
import { SessionSearchIndex } from "../session-search-index.js";

const ID = "aaaaaaaa-1111-4222-8333-444444444444";
const OTHER = "bbbbbbbb-1111-4222-8333-444444444444";
const OLD = { role: "user", content: "needle in the old text", meta: { messageId: "row-1" } };
const NEW = { role: "user", content: "accepted question", meta: { messageId: "row-2" } };

describe("search rows written after an accepted input", () => {
  const makeDir = useTempDirs("ave-owed-search-");
  const upserts = vi.spyOn(SessionSearchIndex.prototype, "upsertSessionAdmitted");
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
    upserts.mockClear();
  });
  afterEach(() => {
    sessions.closeSearchIndex();
    vi.useRealTimers();
  });

  it("saves without indexing, and the next search still finds the text", async () => {
    await sessions.saveSession(ID, [NEW], "before-journal");
    expect(sessions.loadSession(ID)).toEqual([NEW]);
    expect(upserts).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(true);

    expect(sessions.searchSessions("accepted")).toHaveLength(1);
    expect(sessions.searchSessions("needle")).toEqual([]);
    expect(upserts).toHaveBeenCalledOnce();
    expect(existsSync(marker)).toBe(false);
  });

  it("writes the row by itself shortly after, once for the metadata and the message", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await sessions.saveSessionMetadata(ID, { projectRoot: "/example/one" }, "before-journal");
    await sessions.saveSession(ID, [NEW], "before-journal");
    expect(upserts).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(upserts).toHaveBeenCalledOnce();
    expect(existsSync(marker)).toBe(false);
    expect(sessions.searchSessions("accepted", { projectRoot: "/example/one" })).toHaveLength(1);
  });

  it("is settled by a later save of the same conversation", async () => {
    await sessions.saveSession(ID, [NEW], "before-journal");
    await sessions.saveSession(ID, [NEW, { role: "assistant", content: "the answer" }]);
    expect(upserts).toHaveBeenCalledOnce();
    expect(existsSync(marker)).toBe(false);
  });

  it("finds the text after the app ended before the row was written", async () => {
    await sessions.saveSession(ID, [NEW], "before-journal");
    const restarted = new SessionRepository({ aveDir });
    try {
      await restarted.verifyOrRebuildSearchIndex();
      expect(restarted.searchSessions("accepted")).toHaveLength(1);
      expect(restarted.searchSessions("needle")).toEqual([]);
      expect(existsSync(marker)).toBe(false);
    } finally {
      restarted.closeSearchIndex();
    }
  });

  it("writes the row when the index is closed, so a normal end needs no rebuild", async () => {
    await sessions.saveSession(ID, [NEW], "before-journal");
    sessions.closeSearchIndex();
    expect(existsSync(marker)).toBe(false);
    expect(new SessionRepository({ aveDir }).searchSessions("accepted")).toHaveLength(1);
  });

  it("keeps the marker while another such save is still being written", async () => {
    const release = deferred<void>();
    const entered = deferred<void>();
    const write = atomic.writeUtf8FileAtomic;
    const held = vi.spyOn(atomic, "writeUtf8FileAtomic").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return write(...args);
    });
    const pending = sessions.saveSession(OTHER, [NEW], "before-journal");
    await entered.promise;
    await sessions.saveSession(ID, [NEW], "before-journal");
    expect(sessions.searchSessions("accepted")).toHaveLength(1);
    expect(existsSync(marker)).toBe(true);
    // A whole rebuild that ends now has not read the pending save either.
    await sessions.verifyOrRebuildSearchIndex();
    expect(existsSync(marker)).toBe(true);
    release.resolve();
    await pending;
    held.mockRestore();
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
    await sessions.saveSession(ID, [NEW], "before-journal");
    upserts.mockReturnValueOnce(false);
    sessions.closeSearchIndex();
    expect(existsSync(marker)).toBe(true);
    // A new run finds a marker it did not write: only a rebuild may remove it.
    const restarted = new SessionRepository({ aveDir });
    // As after a boot check that could not rebuild.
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
