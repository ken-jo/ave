import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readSync, renameSync, statSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { deferred } from "../../__tests__/support/deferred.js";
import * as namespace from "../../main/storage/feature-namespace.js";
import { StarredStore } from "../../data/starred-store.js";
import { handleChatGetHistory, handleChatSessionHistory } from "../../ipc/handlers/chat.js";
import * as atomic from "../../lib/atomic-file.js";
import * as trust from "../../shared/ave-home-trust.js";
import { scheduleRunKey } from "../../shared/routines-types.js";
import * as journal from "../session-turn-journal.js";
import { SessionRepository } from "../session-repository.js";
import { scanMatchingJsonlLines } from "../session-jsonl.js";
import { historyCursor, historyRevision, LARGE_SESSION_BYTES, readSessionHistoryPage } from "../session-history-page.js";
import { readLargeUsage, regularTranscript } from "../large-session-resume.js";
import { WindowsSessionRepository } from "../session-repository-win32.js";
import { SessionSearchIndex } from "../session-search-index.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync), readSync: vi.fn(fs.readSync) };
});

const ID = "aaaaaaaa-1111-4222-8333-444444444444";
const ROWS = [{ role: "user", content: "Searchable title" }];
let dir: string;
let sessions: SessionRepository;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "session-io-"));
  sessions = new SessionRepository({ aveDir: dir });
});
afterEach(async () => {
  vi.restoreAllMocks();
  sessions.closeSearchIndex();
  await cleanupTmpDir(dir);
});

it.each(["append", "rewrite"])("sees a concurrent schedule %s after owned progress", async (operation) => {
  const path = join(dir, "sessions", `${ID}.jsonl`);
  const rows = ["first".repeat(100), "second"].map((content, i) => ({ role: "user", content, meta: { messageId: String(i) } }));
  await sessions.saveSession(ID, rows.slice(0, 1));
  expect(sessions.listScheduleRunRecords(ID)).toEqual([]);
  const prefixBytes = statSync(path).size;
  vi.mocked(readFileSync).mockClear();

  const run = { routineId: "digest", firedAt: "2026-01-01T12:00:00.000Z", status: "done" };
  const record = { kind: "schedule-run", id: scheduleRunKey(run.routineId, run.firedAt), title: "Digest", recordedAt: 42, run };
  const append = journal.appendJsonlRecords;
  vi.spyOn(journal, "appendJsonlRecords").mockImplementationOnce(async (...args) => {
    const result = await append(...args);
    // A writer outside the lock lands after the append but before the repository observes the new version.
    const line = JSON.stringify(record);
    if (operation === "rewrite") {
      const before = statSync(path);
      writeFileSync(path, `${line.padEnd(prefixBytes - 1)}\n`, { flag: "r+" });
      expect(statSync(path)).toMatchObject({ size: before.size, ino: before.ino });
    } else {
      appendFileSync(path, `${line}\n`);
    }
    return result;
  });
  expect(await sessions.appendSessionProgress(ID, rows)).toBe("appended");
  vi.mocked(readFileSync).mockClear();
  expect(sessions.listScheduleRunRecords(ID)).toEqual([record]);
  expect(readFileSync).not.toHaveBeenCalledWith(path);
});

it("reads sparse schedule lines once in file order, including an unterminated last record", async () => {
  const path = join(dir, "sessions", `${ID}.jsonl`);
  expect(sessions.listScheduleRunRecords(ID)).toEqual([]);
  await sessions.saveSession(ID, ROWS);
  const run = { routineId: "digest", firedAt: "2026-01-01T12:00:00.000Z", status: "done" };
  const first = { kind: "schedule-run", id: scheduleRunKey(run.routineId, run.firedAt), title: "schedule-run", recordedAt: 42, run };
  const lastRun = { ...run, firedAt: "2026-01-02T12:00:00.000Z" };
  const last = { ...first, id: scheduleRunKey(run.routineId, lastRun.firedAt), run: lastRun, title: "회의 기록" };
  const content = JSON.stringify({ role: "user", content: "대화".repeat(4096) });
  writeFileSync(path, [
    JSON.stringify(first),
    content,
    JSON.stringify({ role: "user", content: "schedule-run" }),
    '{"kind":"schedule-run",',
    JSON.stringify({ ...first, id: "invalid" }),
    "",
    JSON.stringify(last),
  ].join("\r\n"));
  expect(sessions.listScheduleRunRecords(ID)).toEqual([first, last]);
  writeFileSync(path, content);
  expect(sessions.listScheduleRunRecords(ID)).toEqual([]);
});

it("reads schedule markers and UTF-8 titles across blocks without a whole transcript read", async () => {
  await sessions.saveSession(ID, ROWS);
  const path = join(dir, "sessions", `${ID}.jsonl`);
  const run = { routineId: "digest", firedAt: "2026-01-01T12:00:00.000Z", status: "done" as const };
  const record = { kind: "schedule-run", id: scheduleRunKey(run.routineId, run.firedAt), title: "회의", recordedAt: 42, run };
  const line = JSON.stringify(record);
  const block = 1024 * 1024;
  const marker = '"schedule-run"';
  const splits = [0, ...Array.from({ length: marker.length }, (_, i) => line.indexOf(marker) + i), line.indexOf("회의") + 1, Buffer.byteLength(line)];
  vi.spyOn(sessions, "isLargeSession").mockReturnValue(true);
  vi.mocked(readFileSync).mockClear();
  for (const split of splits) {
    writeFileSync(path, `${" ".repeat(block - split - 1)}\n${line}\r\n${line}`);
    expect(sessions.listScheduleRunRecords(ID)).toEqual([record, record]);
    await expect(sessions.listDisplayedScheduleRuns(ID)).resolves.toEqual([record, record]);
  }
  // The marker can be an ordinary string value, even in a large historical row.
  writeFileSync(path, `{"label":${marker},"text":"${"x".repeat(32 * block)}"}\n${line}\n`);
  expect(sessions.listScheduleRunRecords(ID)).toEqual([record]);
  expect(await sessions.appendScheduleRunRecord(ID, "duplicate", run)).toBe(false);
  expect(vi.mocked(readFileSync).mock.calls.map(([name]) => name)).not.toContain(path);
});

it("rejects a transcript changed while matching a schedule line", async () => {
  await sessions.saveSession(ID, ROWS);
  const path = join(dir, "sessions", `${ID}.jsonl`);
  writeFileSync(path, '{"kind":"schedule-run"}\n');
  expect(() => scanMatchingJsonlLines(path, '"schedule-run"', () => appendFileSync(path, "{}\n")))
    .toThrow("Session source changed during scan");
});

it("propagates a schedule transcript read failure other than a missing path", async () => {
  await sessions.saveSession(ID, ROWS);
  const error = Object.assign(new Error("Read denied"), { code: "EACCES" });
  vi.mocked(readSync).mockImplementationOnce(() => { throw error; });
  expect(() => sessions.listScheduleRunRecords(ID)).toThrow(error);
});

it("keeps usage rows across chunk boundaries without retaining the transcript", async () => {
  const path = join(dir, "sessions", `${ID}.jsonl`);
  const meta = { messageId: "answer", createdAt: 123456, turnSummary: { costUsd: 0.6 } };
  await sessions.saveSession(ID, ROWS);
  appendFileSync(path, [
    { role: "assistant", content: "a".repeat(1_050_000), meta },
    { role: "tool_result", content: "b".repeat(1_050_000), meta },
    { role: "assistant", content: "no usage yet" },
  ].map(row => JSON.stringify(row)).join("\n"));
  const file = regularTranscript(path);
  expect(await readLargeUsage(path, file, "version")).toEqual({
    version: "version", messages: [{ role: "assistant", meta }],
  });
  appendFileSync(path, "\n");
  await expect(readLargeUsage(path, file)).rejects.toThrow("changed");
});

it.each([128, 256].flatMap(kib => [-1, 0, 1].map(delta => kib * 1024 + delta)))("retains the first turn beside a reverse read boundary (%i bytes)", size => {
  const path = join(dir, "sessions", `${ID}.jsonl`);
  const first = { role: "user", content: "처음" };
  const prefix = `${JSON.stringify(first)}\r\n`;
  const last = { role: "assistant", content: "답변🙂" };
  last.content += "x".repeat(size - Buffer.byteLength(JSON.stringify(last)));
  const archived = prefix + JSON.stringify(last);
  writeFileSync(path, `${archived}\n${JSON.stringify({ role: "user", content: "later" })}`);
  const end = Buffer.byteLength(archived);
  const source = historyRevision(ID, regularTranscript(path));
  const page = readSessionHistoryPage(path, ID, historyCursor(source, end),
    (_id, offset, row) => ({ offset, row }), { source, copy: source, end });
  expect(page).toEqual({
    start: 0, end, bytes: end,
    messages: [{ offset: 0, row: first }, { offset: Buffer.byteLength(prefix), row: last }],
  });
});

it("stops a reverse scan at the preceding delimiter of a full page", () => {
  const path = join(dir, "sessions", `${ID}.jsonl`);
  const line = `${JSON.stringify(ROWS[0]).padEnd(16 * 1024 - 1)}\n`;
  const block = line.repeat(16);
  writeFileSync(path, block + block + line);
  const end = Buffer.byteLength(block) * 2;
  const source = historyRevision(ID, regularTranscript(path));
  vi.mocked(readSync).mockClear();
  const page = readSessionHistoryPage(path, ID, historyCursor(source, end),
    (_id, offset) => offset, { source, copy: source, end });
  expect(page?.messages).toEqual(Array.from({ length: 16 }, (_, index) => block.length + index * line.length));
  expect(page?.before).toBe(historyCursor(source, block.length));
  const bytes = vi.mocked(readSync).mock.results.reduce((sum, read) => sum + Number(read.value), 0);
  // Allow delimiter look-behind, but never another full chunk to locate the first row.
  expect(bytes).toBeLessThanOrEqual(block.length + line.length);
});

it("reuses only cleared history scratch space after normal and failed reads", () => {
  const path = join(dir, "sessions", `${ID}.jsonl`);
  const block = (content: string) => `${JSON.stringify({ role: "user", content }).padEnd(16 * 1024 - 1)}\n`.repeat(16);
  const first = block("earlier");
  const end = first.length * 2;
  writeFileSync(path, first + block("later") + first);
  const source = historyRevision(ID, regularTranscript(path));
  const read = (offset: number, stamp: Parameters<typeof readSessionHistoryPage>[3]) =>
    readSessionHistoryPage(path, ID, historyCursor(source, offset), stamp, { source, copy: source, end });
  vi.mocked(readSync).mockClear();
  let nested = false;
  const page = read(end, (_id, _offset, row) => {
    if (!nested) {
      nested = true;
      expect(read(first.length, (_id, _offset, item) => item)?.messages[0]).toEqual({ role: "user", content: "earlier" });
    }
    return row;
  });
  expect(page?.messages).toEqual(Array(16).fill({ role: "user", content: "later" }));
  expect(() => read(end, () => { throw new Error("stamp failed"); })).toThrow("stamp failed");
  const chunks = new Set(vi.mocked(readSync).mock.calls.map(([, data]) => data.buffer));
  expect(chunks.size).toBe(2);
  for (const chunk of chunks) expect(Buffer.from(chunk).some(byte => byte !== 0)).toBe(false);
});

it("rejects a history source that changes while stamping the page", () => {
  const path = join(dir, "sessions", `${ID}.jsonl`);
  const first = `${JSON.stringify(ROWS[0])}\n`;
  writeFileSync(path, `${first}${first}`);
  const end = Buffer.byteLength(first);
  const source = historyRevision(ID, regularTranscript(path));
  expect(() => readSessionHistoryPage(path, ID, historyCursor(source, end), () => appendFileSync(path, first),
    { source, copy: source, end })).toThrow("Session source changed during scan");
});

it("revisits exact byte ranges across archival without replaying the live suffix", async () => {
  const path = join(dir, "sessions", `${ID}.jsonl`);
  await sessions.saveSession(ID, ROWS);
  truncateSync(path, LARGE_SESSION_BYTES);
  const turns = Array.from({ length: 128 }, (_, i) => ({ role: "user", content: `질문 ${i} 🙂` }));
  const encode = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\r\n");
  appendFileSync(path, `\n${encode(turns)}`);
  const source = historyRevision(ID, regularTranscript(path));
  const newest = sessions.loadHistoryPage(ID);
  if (!newest?.before) throw new Error("Missing recent cursor");
  const recent = sessions.loadHistoryPage(ID, newest.before);
  if (!recent?.before) throw new Error("Missing middle cursor");
  const middle = sessions.loadHistoryPage(ID, recent.before);
  if (!middle?.before) throw new Error("Missing earlier cursor");
  const oldest = sessions.loadHistoryPage(ID, middle.before);
  if (!oldest) throw new Error("Missing earlier page");
  expect([oldest.end, middle.end, recent.end, newest.end]).toEqual([middle.start, recent.start, newest.start, statSync(path).size]);
  expect([oldest, middle, recent, newest].flatMap(page => page.messages)).toMatchObject(turns);
  expect(middle.bytes).toBe(Buffer.byteLength(`${encode(turns.slice(32, 64))}\r\n`));
  expect(sessions.loadHistoryPage(ID, recent.before)).toEqual(middle);
  expect(sessions.loadHistoryPage(ID, newest.before)).toEqual(recent);
  expect(() => sessions.loadHistoryPage(ID, historyCursor(source, recent.start + 1))).toThrow("Stale");

  const folder = join(dir, "sessions", ".checkpoints", ID);
  mkdirSync(folder, { recursive: true });
  const archived = join(folder, "1.jsonl");
  renameSync(path, archived);
  const boundary = { role: "user", content: "summary", meta: { compactBoundary: true } };
  writeFileSync(path, encode([boundary, ...turns.slice(64)]));
  const copy = historyRevision(ID, regularTranscript(archived));
  await sessions.saveSessionMetadata(ID, { checkpoints: [{
    id: "boundary", trigger: "manual", triggeredAt: new Date().toISOString(), compactNum: 1, ctxUsageAtTrigger: 1,
    summary: "summary", messageCountAtTrigger: turns.length, archivedHistory: { source, copy, end: recent.start },
  }] });
  expect(sessions.archivedHistoryBefore(ID, boundary)).toBe(recent.before);
  expect(sessions.loadHistoryPage(ID, middle.before)).toEqual(oldest);
  expect(sessions.loadHistoryPage(ID, recent.before)).toEqual(middle);
  expect(() => sessions.loadHistoryPage(ID, newest.before)).toThrow("Stale");
  appendFileSync(archived, "\n");
  expect(() => sessions.loadHistoryPage(ID, recent.before)).toThrow("Invalid history page source");
});

it("pages complete turns on the ordinary open path without reading the full transcript", async () => {
  const path = join(dir, "sessions", `${ID}.jsonl`);
  await sessions.saveSession(ID, ROWS);
  truncateSync(path, LARGE_SESSION_BYTES);
  const text = "한글🙂".repeat(30_000);
  const rows = [
    ...Array.from({ length: 64 }, (_, i) => ({ role: "user", content: `turn ${i}` })),
    { role: "user", content: "start" },
    { role: "assistant", content: "", toolCalls: [{ id: "a", name: "read_file", input: {} }] },
    { kind: "schedule-run" },
    { role: "tool_result", toolUseId: "a", content: text },
    { role: "user", content: "notice", meta: { withinTurn: true } },
    { role: "assistant", content: "end" },
  ];
  appendFileSync(path, `\n${rows.map(row => JSON.stringify(row)).join("\r\n")}`);
  const listPersistedSpawnsForOrigin = vi.fn(() => []);
  const deps = {
    memoryManager: { sessions },
    getSubAgentRunner: () => ({ listPersistedSpawnsForOrigin }),
    conversationLoop: {
      getHistory: () => { throw new Error("display must not use model history"); },
      getSessionId: () => ID, getSessionKind: () => "main",
      getSessionRoutineId: vi.fn(), getSessionRoutineTitle: vi.fn(), getSessionProjectRoot: vi.fn(),
      getSessionProjectName: vi.fn(), getSessionProjectIsDefault: () => false,
    },
  } as unknown as Parameters<typeof handleChatGetHistory>[0];
  const full = vi.spyOn(sessions, "loadSession");
  const saved = handleChatSessionHistory(deps, ID);
  expect(listPersistedSpawnsForOrigin).toHaveBeenCalledWith(ID);
  expect(saved.restoredSubAgents).toEqual([]);
  expect(saved.messages.map(m => m.content)).toEqual(["start", "", text, "notice", "end"]);
  const live = handleChatGetHistory(deps);
  expect(live.messages).toEqual(saved.messages);
  const before = saved.historyPage?.before;
  if (!before) throw new Error("Expected earlier history");
  const end = statSync(path).size;
  const bytes = Buffer.byteLength(rows.slice(64).map(row => JSON.stringify(row)).join("\r\n"));
  expect(saved.historyPage).toEqual({ before, start: end - bytes, end, bytes });
  expect(live.historyPage).toEqual(saved.historyPage);
  listPersistedSpawnsForOrigin.mockClear();
  const metadata = vi.spyOn(sessions, "readSessionMetadataStrict");
  const listing = vi.spyOn(sessions, "getSessionListEntry");
  const older = handleChatSessionHistory(deps, ID, before);
  expect(older.restoredSubAgents).toBeUndefined();
  expect(listPersistedSpawnsForOrigin).not.toHaveBeenCalled();
  expect(metadata).not.toHaveBeenCalled();
  expect(listing).not.toHaveBeenCalled();
  const previousBytes = Buffer.byteLength(rows.slice(32, 64).map(row => `${JSON.stringify(row)}\r\n`).join(""));
  expect(older.historyPage).toMatchObject({ start: end - bytes - previousBytes, end: end - bytes, bytes: previousBytes });
  expect(older.messages).toHaveLength(32);
  expect(older.messages[0].content).toBe("turn 32");
  expect(older.messages.at(-1)?.index).toBeLessThan(saved.messages[0].index);
  expect(older.messages.at(-1)?.messageId).not.toBe(saved.messages[0].messageId);
  expect(handleChatSessionHistory(deps, ID, `x${before}`).ok).toBe(false);
  appendFileSync(path, "\n");
  expect(handleChatSessionHistory(deps, ID, before).ok).toBe(false);
  truncateSync(path, 0);
  expect(handleChatSessionHistory(deps, ID, before).ok).toBe(false);
  expect(full).not.toHaveBeenCalled();
});

it("reads only the selected entry for live and saved history titles", async () => {
  await sessions.saveSession(ID, ROWS);
  const list = vi.spyOn(sessions, "listSessions");
  const deps = {
    memoryManager: { sessions },
    conversationLoop: {
      getHistory: () => ({ getMessages: () => ROWS }), getSessionId: () => ID, getSessionKind: () => "main",
      getSessionRoutineId: vi.fn(), getSessionRoutineTitle: vi.fn(), getSessionProjectRoot: vi.fn(),
      getSessionProjectName: vi.fn(), getSessionProjectIsDefault: () => false,
    },
  } as unknown as Parameters<typeof handleChatGetHistory>[0];
  expect(handleChatGetHistory(deps).sessionTitle).toBe("Searchable title");
  expect(handleChatSessionHistory(deps, ID)).toMatchObject({ sessionTitle: "Searchable title" });
  expect(list).not.toHaveBeenCalled();
});

it.each([["ordinary", SessionRepository], ["policy-aware", WindowsSessionRepository]] as const)("keeps the transcript lock until publication in %s", async (_kind, Repository) => {
  sessions = new Repository({ aveDir: dir });
  const path = join(dir, "sessions", `${ID}.jsonl`);
  const release = deferred<void>();
  const entered = deferred<void>();
  const write = atomic.writeUtf8FileAtomic;
  const writer = vi.spyOn(atomic, "writeUtf8FileAtomic").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    return write(...args);
  });
  const first = sessions.saveSession(ID, ROWS);
  await Promise.race([entered.promise, first]);
  const second = sessions.appendSessionProgress(ID, []);
  try {
    expect(writer).toHaveBeenCalledWith(path, expect.any(String), undefined, 7);
    expect(statSync(`${path}.lock`).isDirectory()).toBe(true);
  } finally {
    release.resolve();
    await Promise.all([first, second]);
  }
  expect(sessions.loadSession(ID)).toEqual([]);
});

it.each(["direct", "refreshed"] as const)("leaves the index unchanged at shutdown after %s admission is withdrawn", async (mode) => {
  let enabled = true;
  const policy = () => enabled ? "enabled" as const : "inactive" as const;
  const repository = new WindowsSessionRepository({
    aveDir: dir,
    ...(mode === "direct" ? { getSearchIndexPolicy: policy } : { refreshSearchIndexPolicy: async () => policy }),
  });
  sessions = repository;
  await repository.saveSession(ID, ROWS);
  expect(await repository.searchSessionsWithCurrentPolicy("searchable")).toHaveLength(1);
  const index = join(dir, "search", "index.db");
  const before = readFileSync(index);
  enabled = false;
  expect(await repository.searchSessionsWithCurrentPolicy("searchable")).toEqual({ unanswered: "unavailable" });
  repository.closeSearchIndex();
  expect(readFileSync(index).equals(before)).toBe(true);
});

it.each([["ordinary", SessionRepository], ["policy-aware", WindowsSessionRepository]] as const)("reindexes cleared tool output from persisted rows on rename in %s", async (_kind, Repository) => {
  sessions = new Repository({ aveDir: dir });
  await sessions.saveSession(ID, [...ROWS, {
    role: "tool_result", toolUseId: "result", toolName: "read_file", content: "ephemeralneedle",
    meta: { compactedAt: "2026-01-01T00:00:00.000Z" },
  }]);
  expect(sessions.searchSessions("ephemeralneedle")).toHaveLength(1);
  await sessions.updateSessionRowFields(ID, { title: "Updated" });
  expect(sessions.searchSessions("ephemeralneedle")).toEqual([]);
  expect(sessions.searchSessions("searchable")).toHaveLength(1);
});

it("releases ordinary handles between operations on locking hosts and otherwise reuses them until shutdown", async () => {
  const close = vi.spyOn(SessionSearchIndex.prototype, "close");
  await sessions.saveSession(ID, ROWS);
  expect(sessions.searchSessions("searchable")).toHaveLength(1);
  expect(close).toHaveBeenCalledTimes(process.platform === "win32" ? 2 : 0);
  close.mockClear();
  sessions.closeSearchIndex();
  expect(close).toHaveBeenCalledOnce();
});

it.each([["ordinary", SessionRepository], ["policy-aware", WindowsSessionRepository]] as const)("reuses persisted search content on a repeated rename in %s", async (_kind, Repository) => {
  sessions = new Repository({ aveDir: dir });
  await sessions.saveSession(ID, ROWS);
  await sessions.updateSessionRowFields(ID, { title: "First" });
  const read = vi.spyOn(sessions, "loadSession");
  await sessions.updateSessionRowFields(ID, { title: "Renamed" });
  expect(sessions.searchSessions("searchable")).toHaveLength(1);
  expect(read).not.toHaveBeenCalled();
  expect(sessions.getSessionListEntry(ID)?.title).toBe("Renamed");
});

async function restoreMissingSearchRow(Repository: typeof SessionRepository) {
  sessions = new Repository({ aveDir: dir });
  await sessions.saveSession(ID, ROWS);
  await sessions.updateSessionRowFields(ID, { title: "First" });
  unlinkSync(join(dir, "search", "index.db"));
  await sessions.updateSessionRowFields(ID, { title: "Renamed" });
  expect(sessions.searchSessions("searchable")).toHaveLength(1);
}

it.runIf(process.platform === "win32")("restores a missing search row after index replacement in the ordinary store", () =>
  restoreMissingSearchRow(SessionRepository));

it("restores a missing search row after index replacement in the policy-aware store", () =>
  restoreMissingSearchRow(WindowsSessionRepository));

it("reuses capture ownership until a transcript or checkpoint changes", async () => {
  const capture = sessions.startToolOutputCapture(ID, "first");
  capture.append(Buffer.from("owned"));
  const outputArtifact = await capture.finish();
  expect(outputArtifact.status).toBe("complete");
  const rows = [{ role: "tool_result", toolUseId: "first", content: "owned", meta: { outputArtifact } }];
  await sessions.saveCheckpointSnapshot(ID, 1, rows);
  await sessions.saveSession(ID, []);
  const checkpoint = join(dir, "sessions", ".checkpoints", ID, "1.jsonl");
  const path = join(dir, "sessions", `${ID}.jsonl`);
  const probe = async () => {
    const next = sessions.startToolOutputCapture(ID, "probe");
    expect((await next.finish()).status).toBe("complete");
    next.abandon?.();
  };
  await probe();
  vi.mocked(readFileSync).mockClear();
  await probe();
  expect.soft(vi.mocked(readFileSync).mock.calls.map(([name]) => name)).not.toContain(path);
  expect.soft(vi.mocked(readFileSync).mock.calls.map(([name]) => name)).not.toContain(checkpoint);
  const original = readFileSync(checkpoint);
  writeFileSync(path, original);
  writeFileSync(checkpoint, Buffer.alloc(original.length, 32));
  utimesSync(checkpoint, 1, 1);
  await probe();
  expect(sessions.loadToolOutputArtifact(ID, "first", outputArtifact)).toBe("owned");
  writeFileSync(path, "\n");
  await probe();
  expect(sessions.loadToolOutputArtifact(ID, "first", outputArtifact)).toBeNull();
});

it("keeps the transcript intact until the deletion marker lands and rejects failed publication", async () => {
  await sessions.saveSession(ID, ROWS);
  const transcript = join(dir, "sessions", `${ID}.jsonl`);
  const marker = join(dir, "sessions", `.${ID}.deleted`);
  const before = readFileSync(transcript);
  const failure = new Error("marker still locked");
  const write = vi.spyOn(atomic, "replaceUtf8FileAtomicIf").mockImplementationOnce(async (path, body, current) => {
    expect(path).toBe(marker);
    expect(body).toBe("true\n");
    expect(current()).toBe(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(readFileSync(transcript)).toEqual(before);
    throw failure;
  });
  await expect(sessions.deleteSession(ID)).rejects.toBe(failure);
  expect(write).toHaveBeenCalledOnce();
  expect(readFileSync(transcript)).toEqual(before);
  expect(existsSync(marker)).toBe(false);
  await sessions.deleteSession(ID);
  expect(readFileSync(marker, "utf8")).toBe("true\n");
  expect(existsSync(transcript)).toBe(false);
});

it("refuses deletion if the sessions directory is replaced while the marker is waiting", async () => {
  await sessions.saveSession(ID, ROWS);
  const parent = join(dir, "sessions");
  const old = join(dir, "original");
  const transcript = join(parent, `${ID}.jsonl`);
  const before = readFileSync(transcript);
  vi.spyOn(atomic, "replaceUtf8FileAtomicIf").mockImplementationOnce(async (_path, _body, current) => {
    expect(current()).toBe(true);
    await Promise.resolve();
    renameSync(parent, old);
    try {
      mkdirSync(parent);
      return current();
    } finally {
      renameSync(parent, join(dir, "substitute"));
      renameSync(old, parent);
    }
  });
  await expect(sessions.deleteSession(ID)).rejects.toThrow("Session directory changed");
  expect(readFileSync(transcript)).toEqual(before);
  expect(existsSync(join(parent, `.${ID}.deleted`))).toBe(false);
});

it("retries star reads after a lock and merges from disk instead of publishing an old list", async () => {
  const filePath = join(dir, "starred.json");
  const entry = { sessionId: ID, messageIndex: 0, role: "user", text: "original" };
  const first = await new StarredStore({ filePath }).add(entry);
  const original = readFileSync(filePath);
  const locked = () => { throw Object.assign(new Error("locked"), { code: "EACCES" }); };
  const read = vi.spyOn(trust, "readAveHomeInputSync").mockImplementationOnce(locked);
  const store = new StarredStore({ filePath });
  expect(() => store.list()).toThrow("locked");
  const refused = { status: "untrusted", bytes: original, reason: "home-refused" } as const;
  read.mockReturnValueOnce(refused);
  expect(() => store.list()).toThrow();
  expect(store.list()).toEqual([first]);
  read.mockImplementationOnce(locked);
  await expect(store.remove(first.id)).rejects.toThrow("locked");
  read.mockReturnValueOnce(refused);
  await expect(store.clear()).rejects.toThrow();
  expect(readFileSync(filePath)).toEqual(original);
  const second = await new StarredStore({ filePath }).add({ ...entry, messageIndex: 1 });
  expect(await store.remove(first.id)).toBe(true);
  expect(store.list()).toEqual([second]);
  expect(new StarredStore({ filePath }).list()).toEqual([second]);
});

it.each(["truncated", "bad row"])("preserves %s starred bytes and keeps valid rows before replacing", async (damage) => {
  const filePath = join(dir, "starred.json");
  const entry = { sessionId: ID, messageIndex: 0, role: "user", text: "original" };
  const first = await new StarredStore({ filePath }).add(entry);
  const original = damage === "truncated" ? Buffer.from([0x5b, 0x22, 0xec]) : Buffer.from(JSON.stringify([first, {}]));
  writeFileSync(filePath, original);
  const store = new StarredStore({ filePath });
  const kept = damage === "truncated" ? [] : [first];
  expect(store.list()).toEqual(kept);
  expect(existsSync(`${filePath}.damaged.bak`)).toBe(false);
  const added = await store.add({ ...entry, messageIndex: 1 });
  expect(readFileSync(`${filePath}.damaged.bak`)).toEqual(original);
  expect(new StarredStore({ filePath }).listBySession(ID)).toEqual([...kept, added]);
});

it("refuses to replace stars changed while staging and retries with the new rows", async () => {
  const filePath = join(dir, "starred.json");
  const store = new StarredStore({ filePath });
  const entry = { sessionId: ID, messageIndex: 0, role: "user", text: "saved" };
  const first = await store.add(entry);
  const other = { ...first, id: "other", messageIndex: 1 };
  vi.spyOn(atomic, "replaceUtf8FileAtomicIf").mockImplementationOnce(async (path, _body, current) => {
    writeFileSync(path, JSON.stringify([first, other]));
    return current();
  });
  await expect(store.remove(first.id)).rejects.toThrow("changed before commit");
  expect(new StarredStore({ filePath }).listBySession(ID)).toEqual([first, other]);
  expect(await store.remove(first.id)).toBe(true);
  expect(store.list()).toEqual([other]);
});

it("replaces the starred file atomically", async () => {
  const filePath = join(dir, "starred.json");
  const store = new StarredStore({ filePath });
  const guarded = vi.spyOn(namespace, "writeAuthorityFileAtomicAtPathIf");
  const write = vi.spyOn(atomic, "replaceUtf8FileAtomicIf");
  await store.add({ sessionId: ID, messageIndex: 0, role: "user", text: "saved" });
  expect(guarded).toHaveBeenCalledExactlyOnceWith(filePath, expect.any(String), expect.any(Function));
  expect(write).toHaveBeenCalledExactlyOnceWith(filePath, expect.any(String), expect.any(Function),
    atomic.PRIVATE_FILE_MODE, undefined, undefined);
  expect(new StarredStore({ filePath }).list()).toEqual(store.list());
});

it("serializes stars and publishes only committed changes even when a writer fails", async () => {
  const filePath = join(dir, "starred.json");
  const store = new StarredStore({ filePath });
  const entry = { sessionId: ID, messageIndex: 0, role: "user", text: "saved" };
  const failure = new Error("pre-rename lock");
  const write = vi.spyOn(atomic, "replaceUtf8FileAtomicIf").mockRejectedValueOnce(failure);
  const first = store.add({ ...entry, text: "uncommitted" });
  const second = store.add(entry);
  const duplicate = store.add(entry);
  expect(store.list()).toEqual([]);
  await expect(first).rejects.toBe(failure);
  const saved = await second;
  expect(saved.text).toBe("saved");
  expect(await duplicate).toEqual(saved);
  expect(write).toHaveBeenCalledTimes(2);
  write.mockRejectedValueOnce(failure);
  await expect(store.remove(saved.id)).rejects.toBe(failure);
  expect(store.list()).toEqual([saved]);
  expect(await store.removeBySessionAndIndex(ID, 0)).toBe(true);
  expect(new StarredStore({ filePath }).list()).toEqual([]);
});

it("extends cached ownership when progress appends a tool result", async () => {
  await sessions.saveSession(ID, []);
  const capture = sessions.startToolOutputCapture(ID, "progress");
  capture.append(Buffer.from("log"));
  const outputArtifact = await capture.finish();
  const result = { role: "tool_result", toolUseId: "progress", content: "log", meta: { outputArtifact, messageId: "row" } };
  expect(await sessions.appendSessionProgress(ID, [result])).toBe("appended");
  capture.abandon?.();
  vi.mocked(readFileSync).mockClear();
  const next = sessions.startToolOutputCapture(ID, "later");
  await next.finish();
  next.abandon?.();
  expect(vi.mocked(readFileSync).mock.calls.map(([name]) => name)).not.toContain(join(dir, "sessions", `${ID}.jsonl`));
  expect(sessions.loadToolOutputArtifact(ID, "progress", outputArtifact)).toBe("log");
});
