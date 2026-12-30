import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import * as transcript from "../large-session-resume.js";
import { ArchivedSearchSources } from "../large-session-search.js";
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
  const refresh = vi.fn(async () => () => policy);
  const create = () => {
    const options = { aveDir, refreshSearchIndexPolicy: refresh };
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
  return { sessions, create, scope, file, archive, publish, refresh, policy: (value: SessionSearchIndexPolicy) => { policy = value; } };
}

it("publishes the resumed transcript and checkpoint without a speculative Windows projection", async () => {
  const { sessions, file, archive, refresh } = await fixture(WindowsSessionRepository);
  const source = sessions.largeResumeSource(ID);
  if (!source) throw new Error("Expected a paged source");
  const original = readFileSync(file);
  const { replay, commit, count } = await source(new AbortController().signal);
  const rows: unknown[] = [];
  await replay(message => rows.push(message));
  const compact = { role: "user", content: "new active summary", meta: { messageId: "summary", compactBoundary: true, compactNum: 3 } };
  refresh.mockClear();
  await commit([compact, ...rows.slice(2)], {
    id: "test", compactNum: 3, trigger: "auto-compact", triggeredAt: new Date().toISOString(),
    messageCountAtTrigger: count, ctxUsageAtTrigger: 0.9, summary: "new active summary",
  });
  expect(refresh).not.toHaveBeenCalled();
  expect(readFileSync(archive).equals(original)).toBe(true);
  expect(await sessions.searchSessionsIncludingHistory(QUERY)).toMatchObject([{ sessionId: ID }]);
  expect(refresh).toHaveBeenCalledOnce();
});

it("matches decoded literals and still rejects malformed rows before a miss", async () => {
  const { sessions, file } = await fixture(SessionRepository);
  appendFileSync(file, '{"role":"user","content":"한글 MiXeD\\u002d\\u0037.5"}\n{bad JSON}\n');
  expect(await sessions.searchSessionsIncludingHistory("mixed-7.5")).toMatchObject([
    { sessionId: ID, matchedMessage: "한글 MiXeD-7.5" },
  ]);
  expect(await sessions.searchSessionsIncludingHistory("missing-8.5")).toEqual({ unanswered: "unavailable" });
});

it("preserves the exact UTF-16 excerpt around a decoded mixed-script match", async () => {
  const { sessions, file } = await fixture(SessionRepository);
  const left = `\ud800${"a".repeat(79)}`;
  const right = `${"b".repeat(79)}\udfff`;
  const needle = "한字カな";
  const row = JSON.stringify({ role: "assistant", content: `${"x".repeat(1000) + left + needle + right}y` });
  appendFileSync(file, `${row.replace("한", "\\ud55c")}\n`);
  expect(await sessions.searchSessionsIncludingHistory(needle)).toMatchObject([
    { matchedMessage: `…${left}${needle}${right}…` },
  ]);
});

it("resumes a superseded archive search at a checked row without skipping the match or a later error", async () => {
  const { sessions, file, archive, publish } = await fixture(SessionRepository);
  const filler = `${JSON.stringify({ role: "assistant", content: "x".repeat(1024 * 1024) })}\n`;
  for (let i = 0; i < 31; i++) appendFileSync(file, filler);
  const offset = statSync(file).size;
  appendFileSync(file, '{"role":"user","content":"late target"}\n{broken}\n');
  await publish();
  const controller = new AbortController();
  const original = transcript.scanTranscriptRows;
  const scan = vi.spyOn(transcript, "scanTranscriptRows");
  scan.mockImplementationOnce((path, version, visit, ...rest) =>
    original(path, version, (row, start, length) => {
      const proceed = visit(row, start, length);
      if (start === offset) controller.abort();
      return proceed;
    }, ...rest));
  expect(await sessions.searchSessionsIncludingHistory("late tar", {}, controller.signal)).toEqual({ unanswered: "busy" });
  expect(await sessions.searchSessionsIncludingHistory("late target")).toMatchObject([{ matchedMessage: "late target" }]);
  expect(scan.mock.calls.filter(([path]) => path === archive).at(-1)?.[5]).toBe(offset);
  expect(await sessions.searchSessionsIncludingHistory("late target?")).toEqual({ unanswered: "unavailable" });
  expect(await sessions.searchSessionsIncludingHistory(QUERY)).toHaveLength(1);
});

it("rechecks the first possible archived row for a longer needle, and starts over for a different normalized prefix", async () => {
  const { sessions, file, archive, publish } = await fixture(SessionRepository);
  const first = "ΟΣΑ early 마커-7 and 마커-789 again";
  const second = "ΟΣ later 마커-789 and 마커-790";
  const offset = statSync(file).size;
  const line = (content: string) => `${JSON.stringify({ role: "user", content })}\r\n`;
  appendFileSync(file, line(first) + line(second));
  const scan = vi.spyOn(transcript, "scanTranscriptRows");
  const find = (query: string) => sessions.searchSessionsIncludingHistory(query);
  const start = () => scan.mock.calls.filter(([path]) => path === archive).at(-1)?.[5];
  await publish();
  expect(await find("마커-7")).toMatchObject([{ matchedMessage: first }]);
  expect(start()).toBe(0);
  expect(await find(" 마커-789 ")).toMatchObject([{ matchedMessage: first }]);
  expect(start()).toBe(offset);
  expect(await find("마커-79")).toMatchObject([{ matchedMessage: second }]);
  // Both variants extend the earlier "마커-7"; the row with that shorter hit cannot be skipped.
  expect(start()).toBe(offset);
  expect(await find("마커-790")).toMatchObject([{ matchedMessage: second }]);
  expect(start()).toBe(offset + Buffer.byteLength(line(first)));
  expect(await find("마커-790?")).toEqual([]);
  expect(await find("마커-790??")).toEqual([]);
  expect(start()).toBe(statSync(archive).size);
  expect(await find("마커-79")).toMatchObject([{ matchedMessage: second }]);
  expect(start()).toBe(offset + Buffer.byteLength(line(first)));
  expect(await find("마커-7")).toMatchObject([{ matchedMessage: first }]);
  expect(start()).toBe(0);
  // The final sigma in the shorter lowercase needle changes on extension.
  expect(await find("ΟΣ")).toMatchObject([{ matchedMessage: second }]);
  expect(await find("ΟΣΑ")).toMatchObject([{ matchedMessage: first }]);
  expect(start()).toBe(0);
});

it("reuses only a completed miss on the same sealed revision and never trusts an active-file miss", async () => {
  const { sessions, file, archive, publish } = await fixture(SessionRepository);
  const scan = vi.spyOn(transcript, "scanTranscriptRows");
  const find = (query: string) => sessions.searchSessionsIncludingHistory(query);
  expect(await find("newtarget")).toEqual([]);
  expect(await find("newtarget-extension")).toEqual([]);
  expect(scan.mock.calls.filter(([path]) => path === file).at(-1)?.[5]).toBe(0);
  await publish();
  expect(await find("newtarget")).toEqual([]);
  expect(await find("NEWTARGET-extension")).toEqual([]);
  expect(scan.mock.calls.filter(([path]) => path === archive).at(-1)?.[5]).toBe(statSync(archive).size);
  appendFileSync(archive, "damaged");
  expect(await find("newtarget-extension-more")).toEqual({ unanswered: "unavailable" });
});

it("bounds archive cursors and distinguishes unpaired UTF-16 units", () => {
  const archives = new ArchivedSearchSources();
  archives.remember("one", "q\ud800", 79);
  expect(archives.resumeAt("one", "q\ud801")).toBe(0);
  expect(archives.resumeAt("one", "q\ud800x")).toBe(79);
  for (let i = 0; i < 4; i++) archives.remember("recent", `term${i}`, 100 + i);
  archives.remember("recent", "term2", 102);
  expect(archives.resumeAt("recent", "term0")).toBe(100);
  archives.remember("recent", "term4", 104);
  expect(archives.resumeAt("recent", "term0")).toBe(0);
  expect(archives.resumeAt("recent", "term1")).toBe(101);
  for (let i = 0; i < 128; i++) archives.remember(String(i), "needle", 100);
  expect(archives.resumeAt("one", "q\ud800x")).toBe(0);
  expect(archives.resumeAt("127", "needle")).toBe(100);
});

it("keeps policy and parse failures visible after an archived hit", async () => {
  const { sessions, file, publish, policy } = await fixture(WindowsSessionRepository);
  appendFileSync(file, '{"role":"user","content":"after-gap"}\n{broken}\n');
  await publish();
  const find = (query: string) => sessions.searchSessionsIncludingHistory(query);
  expect(await find("after-ga")).toMatchObject([{ matchedMessage: "after-gap" }]);
  policy("inactive");
  expect(await find("after-gap")).toEqual({ unanswered: "unavailable" });
  policy("enabled");
  expect(await find("after-gap")).toMatchObject([{ matchedMessage: "after-gap" }]);
  expect(await find("after-gap?")).toEqual({ unanswered: "unavailable" });
  expect(await find("after-gap??")).toEqual({ unanswered: "unavailable" });
});

it.each([["ordinary", SessionRepository], ["policy-aware", WindowsSessionRepository]] as const)(
  "finds old text in %s storage before resume, after resume, and after restart", async (_kind, Repository) => {
    const { sessions, create, scope, archive, publish } = await fixture(Repository);
    const scan = vi.spyOn(transcript, "scanTranscriptRows");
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
  const original = transcript.scanTranscriptRows;
  const scan = vi.spyOn(transcript, "scanTranscriptRows");
  policy("inactive");
  expect(await sessions.searchSessionsIncludingHistory(QUERY)).toEqual({ unanswered: "unavailable" });
  expect(scan).not.toHaveBeenCalled();
  policy("enabled");
  scan.mockImplementationOnce((...args) => {
    policy("inactive");
    return original(...args);
  });
  expect(await sessions.searchSessionsIncludingHistory(QUERY)).toEqual({ unanswered: "busy" });
  policy("enabled");
  expect(await sessions.searchSessionsIncludingHistory(QUERY, {}, AbortSignal.abort())).toEqual({ unanswered: "busy" });
  expect(scan).toHaveBeenCalledOnce();
});
