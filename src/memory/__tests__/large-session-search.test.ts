import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { LARGE_SESSION_BYTES } from "../session-history-page.js";
import { SessionRepository } from "../session-repository.js";
import { WindowsSessionRepository } from "../session-repository-win32.js";

const ID = "aaa55555-1111-4222-8333-444444444444";
const OTHER = "bbb55555-1111-4222-8333-444444444444";

it("reads an existing search database and tolerates a previous writer reusing a gap row", async () => {
  const aveDir = mkdtempSync(join(tmpdir(), "search-upgrade-"));
  mkdirSync(join(aveDir, "search"));
  const dbPath = join(aveDir, "search", "index.db");
  const insert = "INSERT INTO sessions_fts (sessionId, content, timestamp, sessionKind, routineId, projectRoot, title) VALUES (?, ?, '', 'main', '', '', '')";
  const before = new Database(dbPath);
  try {
    before.exec(`CREATE VIRTUAL TABLE sessions_fts USING fts5(
      sessionId UNINDEXED, content, timestamp UNINDEXED, sessionKind UNINDEXED,
      routineId UNINDEXED, projectRoot UNINDEXED, title UNINDEXED, tokenize='trigram')`);
    before.prepare(insert).run(OTHER, "existing match");
  } finally {
    before.close();
  }
  const sessions = new WindowsSessionRepository({ aveDir });
  onTestFinished(async () => { sessions.closeSearchIndex(); await cleanupTmpDir(aveDir); });
  expect(await sessions.searchSessionsWithCurrentPolicy("existing")).toMatchObject([{ sessionId: OTHER }]);
  const path = join(aveDir, "sessions", `${ID}.jsonl`);
  writeFileSync(path, "");
  truncateSync(path, LARGE_SESSION_BYTES);
  await sessions.saveSessionMetadata(ID, { sessionKind: "main" });
  expect(await sessions.searchSessionsWithCurrentPolicy("missing")).toEqual({ unanswered: "unavailable" });
  const previous = new Database(dbPath);
  try {
    expect(previous.prepare("SELECT sessionId FROM sessions_fts WHERE sessions_fts MATCH ?").all("existing"))
      .toEqual([{ sessionId: OTHER }]);
    previous.prepare("DELETE FROM sessions_fts WHERE sessionId = ?").run(ID);
    previous.prepare(insert).run(ID, "replaced content");
  } finally {
    previous.close();
  }
  expect(await sessions.searchSessionsWithCurrentPolicy("replaced")).toMatchObject([{ sessionId: ID }]);
  expect(await sessions.searchSessionsWithCurrentPolicy("missing")).toEqual([]);
});

it.each([["ordinary", SessionRepository], ["policy-aware", WindowsSessionRepository]] as const)(
  "keeps ordinary matches while rebuilding a %s index with a paged conversation", async (_kind, Repository) => {
    const aveDir = mkdtempSync(join(tmpdir(), "large-search-"));
    const sessions = new Repository({ aveDir });
    onTestFinished(async () => { sessions.closeSearchIndex(); await cleanupTmpDir(aveDir); });
    const path = join(aveDir, "sessions", `${ID}.jsonl`);
    writeFileSync(path, JSON.stringify({ role: "user", content: "missing text" }));
    truncateSync(path, LARGE_SESSION_BYTES);
    writeFileSync(join(aveDir, "sessions", `${OTHER}.jsonl`), JSON.stringify({ role: "user", content: "normal answer" }));
    const load = vi.spyOn(sessions, "loadSession");
    await sessions.verifyOrRebuildSearchIndex();
    expect(sessions.searchSessions("normal")).toMatchObject([{ sessionId: OTHER }]);
    expect(load).not.toHaveBeenCalledWith(ID);
    if (!(sessions instanceof WindowsSessionRepository)) return;
    const reopened = new WindowsSessionRepository({ aveDir });
    onTestFinished(() => reopened.closeSearchIndex());
    expect(await reopened.searchSessionsWithCurrentPolicy("normal")).toMatchObject([{ sessionId: OTHER }]);
    expect(await reopened.searchSessionsWithCurrentPolicy("missing")).toEqual({ unanswered: "unavailable" });
    expect(await reopened.searchSessionsWithCurrentPolicy("xy", { kind: "routine" })).toEqual([]);
    expect(await reopened.searchSessionsWithCurrentPolicy("xy", { projectRoot: aveDir })).toEqual([]);
    expect(await reopened.searchSessionsWithCurrentPolicy("xy", { projectRoot: aveDir, includeUnscoped: true }))
      .toEqual({ unanswered: "unavailable" });
    truncateSync(path, 0);
    await reopened.saveSession(ID, [{ role: "user", content: "restored" }]);
    expect(await reopened.searchSessionsWithCurrentPolicy("restored")).toMatchObject([{ sessionId: ID }]);
    expect(await reopened.searchSessionsWithCurrentPolicy("missing")).toEqual([]);
  },
);
