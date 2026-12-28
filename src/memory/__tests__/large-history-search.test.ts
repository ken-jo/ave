import { appendFileSync, mkdirSync, mkdtempSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import * as transcript from "../large-session-resume.js";
import { historyRevision } from "../session-history-page.js";
import { SessionRepository } from "../session-repository.js";
import { WindowsSessionRepository } from "../session-repository-win32.js";
import type { SessionSearchIndexPolicy } from "../session-search-index.js";

const ID = "771abc90-b110-4322-8667-27cc70e19812";
const OTHER = "912abc90-b110-4322-8667-27cc70e19812";
const QUERY = "early-source-marker";

async function fixture(Repository: typeof SessionRepository) {
  const aveDir = mkdtempSync(join(tmpdir(), "history-search-"));
  const file = join(aveDir, "sessions", `${ID}.jsonl`);
  const folder = join(aveDir, "sessions", ".checkpoints", ID);
  const archive = join(folder, "3.jsonl");
  const scope = join(aveDir, "fixture-project");
  let policy: SessionSearchIndexPolicy = "enabled";
  const create = () => {
    const options = { aveDir, refreshSearchIndexPolicy: async () => () => policy };
    const sessions = new Repository(options);
    vi.spyOn(sessions, "isLargeSession").mockImplementation(id =>
      id === ID && (statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 1024 * 1024);
    return sessions;
  };
  const sessions = create();
  onTestFinished(async () => {
    vi.restoreAllMocks();
    sessions.closeSearchIndex();
    await cleanupTmpDir(aveDir);
  });
  const rows = [
    { role: "user", content: `최초 발화 ${QUERY} first` },
    { role: "assistant", content: "x".repeat(1024 * 1024) },
    { role: "user", content: [{ type: "text", text: '<app-message source="app:fixture">later search 🎵</app-message>' }] },
    { role: "user", content: "hidden marker", meta: { reasoningNudge: true } },
    { role: "assistant", content: "common marker" },
  ];
  writeFileSync(file, `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);
  writeFileSync(join(aveDir, "sessions", `${ID}.meta.json`), JSON.stringify({ projectRoot: scope }));
  writeFileSync(join(aveDir, "sessions", `${OTHER}.jsonl`), JSON.stringify({ role: "user", content: "common marker" }));
  await sessions.verifyOrRebuildSearchIndex();
  const publish = async () => {
    mkdirSync(folder, { recursive: true });
    const source = historyRevision(ID, transcript.regularTranscript(file));
    renameSync(file, archive);
    const copy = historyRevision(ID, transcript.regularTranscript(archive));
    await sessions.saveSession(ID, [{ role: "user", content: "new active text" }]);
    await sessions.saveSessionMetadata(ID, { projectRoot: scope, checkpoints: [{
      id: "test", compactNum: 3, trigger: "manual", triggeredAt: new Date().toISOString(),
      messageCountAtTrigger: 5, ctxUsageAtTrigger: 0.9, summary: "summary", archivedHistory: { source, copy, end: 100 },
    }] });
    if (sessions instanceof WindowsSessionRepository) await sessions.searchIndexIdle();
  };
  return { sessions, create, scope, file, archive, publish, policy: (value: SessionSearchIndexPolicy) => { policy = value; } };
}

it("matches decoded literals and still rejects malformed rows before a miss", async () => {
  const { sessions, file } = await fixture(SessionRepository);
  appendFileSync(file, '{"role":"user","content":"한글 MiXeD\\u002d\\u0037.5"}\n{bad JSON}\n');
  expect(await sessions.searchSessionsIncludingHistory("mixed-7.5")).toMatchObject([
    { sessionId: ID, matchedMessage: "한글 MiXeD-7.5" },
  ]);
  expect(await sessions.searchSessionsIncludingHistory("missing-8.5")).toEqual({ unanswered: "unavailable" });
});

it.each([["ordinary", SessionRepository], ["policy-aware", WindowsSessionRepository]] as const)(
  "finds old text in %s storage before resume, after resume, and after restart", async (_kind, Repository) => {
    const { sessions, create, scope, archive, publish } = await fixture(Repository);
    const scan = vi.spyOn(transcript, "transcriptBatches");
    expect(await sessions.searchSessionsIncludingHistory(QUERY, { projectRoot: join(scope, "other") })).toEqual([]);
    expect(scan).not.toHaveBeenCalled();
    const expected = [{ sessionId: ID, matchedMessage: expect.stringContaining(QUERY) }];
    expect(await sessions.searchSessionsIncludingHistory(QUERY.toUpperCase(), { projectRoot: scope })).toMatchObject(expected);
    expect(await sessions.searchSessionsIncludingHistory("later search")).toMatchObject([{ sessionId: ID, matchedMessage: "later search 🎵" }]);
    expect(await sessions.searchSessionsIncludingHistory("app-message")).toEqual([]);
    expect(await sessions.searchSessionsIncludingHistory("hidden marker")).toEqual([]);
    expect(await sessions.searchSessionsIncludingHistory("common marker")).toMatchObject([{ sessionId: OTHER }, { sessionId: ID }]);
    await publish();
    expect(await sessions.searchSessionsIncludingHistory(QUERY)).toMatchObject(expected);
    expect(await sessions.searchSessionsIncludingHistory("new active text")).toMatchObject([{ sessionId: ID }]);
    sessions.closeSearchIndex();
    const restored = create();
    onTestFinished(() => restored.closeSearchIndex());
    expect(await restored.searchSessionsIncludingHistory(QUERY)).toMatchObject(expected);
    appendFileSync(archive, "\n");
    expect(await restored.searchSessionsIncludingHistory(QUERY)).toEqual({ unanswered: "unavailable" });
    expect(await restored.searchSessionsIncludingHistory("common marker")).toMatchObject([{ sessionId: OTHER }]);
  },
);

it("never scans under refused policy and stops if admission changes during a scan", async () => {
  const { sessions, policy } = await fixture(WindowsSessionRepository);
  const original = transcript.transcriptBatches;
  const scan = vi.spyOn(transcript, "transcriptBatches");
  policy("inactive");
  expect(await sessions.searchSessionsIncludingHistory(QUERY)).toEqual({ unanswered: "unavailable" });
  expect(scan).not.toHaveBeenCalled();
  policy("enabled");
  scan.mockImplementationOnce(async function* (...args) {
    policy("inactive");
    yield* original(...args);
  });
  expect(await sessions.searchSessionsIncludingHistory(QUERY)).toEqual({ unanswered: "busy" });
  policy("enabled");
  expect(await sessions.searchSessionsIncludingHistory(QUERY, {}, AbortSignal.abort())).toEqual({ unanswered: "busy" });
  expect(scan).toHaveBeenCalledOnce();
});
