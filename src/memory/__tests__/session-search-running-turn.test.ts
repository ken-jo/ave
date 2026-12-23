import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { deferred } from "../../__tests__/support/deferred.js";
import { useTempDirs } from "../../__tests__/test-helpers.js";
import { SessionSearchIndex, type SessionSearchIndexPolicy } from "../session-search-index.js";
import { WindowsSessionRepository } from "../session-repository-win32.js";
import * as journal from "../session-turn-journal.js";

const ID = "aaaaaaaa-1111-4222-8333-555555555555";
const OTHER = "bbbbbbbb-1111-4222-8333-555555555555";
const PROJECT = "C:/example/workspace";
const row = (role: string, content: string, messageId: string) => ({ role, content, meta: { messageId } });
const ASKED = row("user", "question text", "row-1");
const ANSWER = row("assistant", "finished answer", "row-2");
const LATER = row("assistant", "second answer", "row-3");
const ELSEWHERE = row("user", "other text", "row-o");
const PARTIAL = { messageId: "row-2", content: "half an answer", updatedAt: 1001 };

type Policy = () => SessionSearchIndexPolicy;
type Repository = WindowsSessionRepository;

describe("index maintenance while a turn runs", () => {
  const makeDir = useTempDirs("ave-search-turn-");
  const open: Repository[] = [];
  const live: Policy = () => "enabled-with-recovery";

  let release: (() => void) | undefined;

  /** Keeps the next check open until it is released, at the latest after the test. */
  function holdNextCheck(check: { mockReturnValueOnce(value: Promise<Policy>): unknown }) {
    const held = deferred<Policy>();
    check.mockReturnValueOnce(held.promise);
    release = () => held.resolve(live);
    return release;
  }

  afterEach(async () => {
    release?.();
    for (const repository of open.splice(0)) {
      for (const id of [ID, OTHER]) repository.endTurnJournal(id);
      await settled(repository);
      repository.closeSearchIndex();
    }
    vi.restoreAllMocks();
  });

  /** The end of a turn asks for its check once the caller has also dropped the sidecar. */
  async function settled(repository: Repository) {
    await Promise.resolve();
    await repository.searchIndexIdle();
  }

  function repositoryIn(aveDir: string) {
    const check = vi.fn(async () => live);
    const repository = new WindowsSessionRepository({ aveDir, refreshSearchIndexPolicy: check });
    open.push(repository);
    return { repository, check, marker: join(aveDir, "sessions", ".search-repair.json"), aveDir };
  }

  /** Two indexed conversations; the turn of the first one is running and has saved partial text. */
  async function running() {
    const started = repositoryIn(makeDir());
    const { repository, check } = started;
    await repository.saveSession(OTHER, [ELSEWHERE]);
    await repository.saveSessionMetadata(OTHER, { projectRoot: PROJECT });
    await repository.saveSession(ID, [ASKED]);
    await repository.searchIndexIdle();
    await repository.beginTurnJournal(ID, 1000);
    await repository.writeTurnPartial(ID, 1000, PARTIAL);
    check.mockClear();
    return started;
  }

  /** What the index file itself holds, without a check or a repair. */
  function matches(aveDir: string, query: string, projectRoot?: string): string[] {
    const index = new SessionSearchIndex(aveDir);
    try {
      return index.open() ? index.query(query, projectRoot ? { projectRoot } : {}).map(entry => entry.sessionId) : [];
    } finally {
      index.close();
    }
  }

  it("starts no check for the text and the rows of the running turn, and one at its end", async () => {
    const { repository, check, marker, aveDir } = await running();
    await repository.appendSessionProgress(ID, [ASKED, ANSWER]);
    await repository.writeTurnPartial(ID, 1000, { ...PARTIAL, messageId: "row-3" });
    await repository.saveSession(ID, [ASKED, ANSWER, LATER]);
    await repository.writeTurnPartial(ID, 1000, { ...PARTIAL, messageId: "row-3", content: "more" });
    await settled(repository);
    expect(check).not.toHaveBeenCalled();

    repository.endTurnJournal(ID);
    repository.clearTurnJournal(ID);
    await settled(repository);
    expect(check).toHaveBeenCalledTimes(1);
    expect(matches(aveDir, "second answer")).toEqual([ID]);
    expect(existsSync(marker)).toBe(false);
  });

  it("indexes what a cancelled or failed turn left behind", async () => {
    const { repository, check, aveDir } = await running();
    repository.endTurnJournal(ID);
    await settled(repository);
    expect(check).toHaveBeenCalledTimes(1);
    expect(matches(aveDir, "half an answer")).toEqual([ID]);
  });

  it("owes nothing to the next start once an interrupted answer is discarded or a finished one has settled", async () => {
    const { repository, check, marker, aveDir } = await running();
    repository.endTurnJournal(ID);
    await settled(repository);
    repository.clearTurnJournal(ID);
    await settled(repository);
    expect(check).toHaveBeenCalledTimes(2);
    expect(matches(aveDir, "half an answer")).toEqual([]);
    expect(existsSync(marker)).toBe(false);

    repository.closeSearchIndex();
    const rebuild = vi.spyOn(SessionSearchIndex.prototype, "writeRebuiltSessions");
    await repositoryIn(aveDir).repository.verifyOrRebuildSearchIndex();
    expect(rebuild).not.toHaveBeenCalled();
  });

  it("completes the index at the end of a turn when another change voids that check", async () => {
    const { repository, check, aveDir } = await running();
    await repository.beginTurnJournal(OTHER, 1000);
    await repository.saveSession(ID, [ASKED, ANSWER]);
    const releaseCheck = holdNextCheck(check);
    repository.endTurnJournal(ID);
    repository.clearTurnJournal(ID);
    await Promise.resolve();
    expect(check).toHaveBeenCalledTimes(1);
    repository.touchSessionTranscript(OTHER, { bump: true });
    releaseCheck();
    await settled(repository);
    expect(check).toHaveBeenCalledTimes(2);
    expect(matches(aveDir, "finished answer")).toEqual([ID]);
  });

  it.each<{ name: string; apply: (r: Repository) => unknown; query: string; project?: string; after: string[] }>([
    { name: "another conversation is saved", apply: r => r.saveSession(OTHER, [row("user", "changed text", "row-c")]), query: "changed text", after: [OTHER] },
    { name: "another conversation is deleted", apply: r => r.deleteSession(OTHER), query: "other text", after: [] },
    { name: "another conversation leaves its project", apply: r => r.saveSessionMetadata(OTHER, {}), query: "other text", project: PROJECT, after: [] },
    { name: "the running conversation is renamed", apply: r => r.saveSessionMetadata(ID, { title: "New name" }), query: "question text", after: [ID] },
    { name: "the running conversation moves to a project", apply: r => r.saveSessionMetadata(ID, { projectRoot: PROJECT }), query: "question text", project: PROJECT, after: [ID] },
    { name: "a project is removed", apply: r => r.detachSessionsFromProject(PROJECT), query: "other text", project: PROJECT, after: [] },
  ])("does not wait for the turn when $name, not even when the turn voids the first check", async ({ apply, query, project, after }) => {
    const { repository, check, aveDir } = await running();
    const releaseCheck = holdNextCheck(check);
    await apply(repository);
    expect(check).toHaveBeenCalledTimes(1);
    await repository.appendSessionProgress(ID, [ASKED, ANSWER]);
    releaseCheck();
    await settled(repository);
    expect(check).toHaveBeenCalledTimes(2);
    expect(matches(aveDir, query, project)).toEqual(after);
    // The rows of the running turn come along, and then it waits again.
    expect(matches(aveDir, "finished answer")).toEqual([ID]);
    await repository.appendSessionProgress(ID, [ASKED, ANSWER, LATER]);
    await repository.writeTurnPartial(ID, 1000, { ...PARTIAL, messageId: "row-4" });
    await settled(repository);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("gives every search its own check, with the rows that still wait", async () => {
    const { repository, check } = await running();
    await repository.saveSession(ID, [ASKED, ANSWER]);
    for (const checks of [1, 2]) {
      expect(await repository.searchSessionsWithCurrentPolicy("finished answer")).toHaveLength(1);
      expect(check).toHaveBeenCalledTimes(checks);
    }
  });

  it("starts no check at quit, and the next start completes the index", async () => {
    const { repository, check, aveDir } = await running();
    await repository.saveSession(ID, [ASKED, ANSWER]);
    repository.touchSessionTranscript(ID, { bump: true });
    repository.endTurnJournal(ID);
    repository.closeSearchIndex();
    await settled(repository);
    expect(check).not.toHaveBeenCalled();
    expect(matches(aveDir, "finished answer")).toEqual([]);

    const restarted = repositoryIn(aveDir);
    await restarted.repository.verifyOrRebuildSearchIndex();
    expect(restarted.check).toHaveBeenCalledTimes(1);
    expect(matches(aveDir, "finished answer")).toEqual([ID]);
  });

  it("does not repeat a check that was refused by the policy", async () => {
    const { repository, check } = await running();
    check.mockResolvedValueOnce(() => "inactive");
    repository.endTurnJournal(ID);
    await settled(repository);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("asks once for the row of another conversation while the policy refuses, and repairs everything afterwards", async () => {
    const { repository, check, marker, aveDir } = await running();
    check.mockResolvedValue(() => "inactive");
    await repository.saveSession(OTHER, [row("user", "changed text", "row-c")]);
    await settled(repository);
    const rows = [ASKED, ANSWER];
    for (const round of [1, 2, 3]) {
      rows.push(row("assistant", `result ${round}`, `round-${round}`));
      await repository.appendSessionProgress(ID, [...rows]);
      await settled(repository);
    }
    expect(check).toHaveBeenCalledTimes(1);
    expect(existsSync(marker)).toBe(true);

    check.mockResolvedValue(live);
    repository.endTurnJournal(ID);
    repository.clearTurnJournal(ID);
    await settled(repository);
    expect(check).toHaveBeenCalledTimes(2);
    expect(matches(aveDir, "changed text")).toEqual([OTHER]);
    expect(matches(aveDir, "finished answer")).toEqual([ID]);
    expect(existsSync(marker)).toBe(false);
  });

  it.each([["", false], [" over an interrupted one", true]])("does not wait for a turn whose journal could not be written%s", async (_name, interrupted) => {
    const { repository, check, marker, aveDir } = await running();
    repository.endTurnJournal(ID);
    if (!interrupted) repository.clearTurnJournal(ID);
    await settled(repository);
    vi.spyOn(journal, "writeTurnInflightRecord").mockRejectedValueOnce(new Error("disk full"));
    await expect(repository.beginTurnJournal(ID, 2000)).rejects.toThrow("disk full");
    await settled(repository);
    check.mockClear();
    await repository.saveSession(ID, [ASKED, ANSWER]);
    await settled(repository);
    expect(check).toHaveBeenCalledTimes(1);
    expect(matches(aveDir, "finished answer")).toEqual([ID]);
    expect(existsSync(marker)).toBe(false);
  });
});
