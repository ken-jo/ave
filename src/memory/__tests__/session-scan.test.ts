import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { useTempDirs } from "../../__tests__/test-helpers.js";
import { scheduleRunKey } from "../../shared/routines-types.js";
import { SessionRepository } from "../session-repository.js";
import { WindowsSessionRepository } from "../session-repository-win32.js";
import { turnInflightPath, writeTurnInflightRecord } from "../session-turn-journal.js";

const ID = "aaaaaaaa-1111-4222-8333-444444444444";
const OTHER_ID = "bbbbbbbb-1111-4222-8333-444444444444";
const MIB = 1024 * 1024;
const run = { routineId: "daily", firedAt: "2026-01-01T00:00:00Z", status: "done" };
const schedule = { kind: "schedule-run", id: scheduleRunKey(run.routineId, run.firedAt), title: "Daily", recordedAt: 1234, run };
const boundary = { role: "user", content: "summary", meta: { compactBoundary: true } };
const calls = { role: "assistant", content: "", toolCalls: ["a", "b"].map(id => ({ id, name: "read_file", input: {} })) };
const result = (id: string) => ({ role: "tool_result", toolUseId: id, content: id, meta: { messageId: "duplicate" } });
const partial = { messageId: "partial", content: "답변", thought: "thinking", updatedAt: 2 };
let sessions: SessionRepository;
let dir: string;
let path: string;

const warn = vi.hoisted(() => vi.fn());
vi.mock("../../lib/logger.js", async (load) => {
  const actual = await load<typeof import("../../lib/logger.js")>();
  return { ...actual, createLogger: (name: string) => ({ ...actual.createLogger(name), warn }) };
});
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return { ...fs, openSync: vi.fn(fs.openSync), readFileSync: vi.fn(fs.readFileSync), statSync: vi.fn(fs.statSync) };
});

describe("sequential session scan", () => {
  const makeDir = useTempDirs("session-scan-");

  beforeEach(() => {
    const aveDir = makeDir();
    sessions = new SessionRepository({ aveDir });
    dir = join(aveDir, "sessions");
    path = join(dir, `${ID}.jsonl`);
  });
  afterEach(() => {
    sessions.closeSearchIndex();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  function write(rows: unknown[]) {
    writeFileSync(path, rows.map(row => `${JSON.stringify(row)}\r\n`).join(""));
  }

  function prepareCheckpoints(...numbers: number[]) {
    const checkpointDir = join(dir, ".checkpoints", ID);
    mkdirSync(checkpointDir, { recursive: true });
    const checkpoints = numbers.map(compactNum => ({
      id: "checkpoint", triggeredAt: run.firedAt, trigger: "manual", ctxUsageAtTrigger: 0.8,
      summary: null, messageCountAtTrigger: 2, compactNum,
    }));
    writeFileSync(join(dir, `${ID}.meta.json`), JSON.stringify({ checkpoints }));
    return numbers.map(compactNum => ({ compactNum, snapshot: join(checkpointDir, `${compactNum}.jsonl`) }));
  }

  function compare() {
    const expected = sessions.loadSession(ID);
    if (!expected) throw new Error("Missing golden session");
    const schedules = sessions.listScheduleRunRecords(ID);
    const seen: unknown[] = [];
    warn.mockClear();
    vi.mocked(readFileSync).mockClear();
    let count = 0;
    const scan = sessions.scanSession(ID, {
      onMessage(row, index) {
        expect(index).toBe(count);
        expect(row).toStrictEqual(expected[count++]);
      },
      onSchedule: row => seen.push(row),
    });
    expect(seen).toStrictEqual(schedules);
    expect(count).toBe(expected.length);
    expect(scan.messageCount).toBe(count);
    expect(scan.bytes).toBe(statSync(path).size);
    expect(vi.mocked(readFileSync).mock.calls.some(([file]) => String(file).endsWith(".jsonl"))).toBe(false);
    return scan;
  }

  it("reserves a later durable id before minting at the reordered absolute index", () => {
    write([boundary]);
    const first = sessions.loadSession(ID);
    if (!first) throw new Error("Missing golden session");
    const claimed = (first[0] as { meta: { messageId: string } }).meta.messageId;
    const rows: unknown[] = [boundary, schedule, calls, result("b"), schedule, result("a"), result("unknown")];
    for (let i = 0; i < 120; i++) {
      rows.push({ role: "user", content: `질문 ${i}`, meta: i % 7 ? { messageId: `u${i}` } : {} },
        { role: "assistant", content: `reply ${i}`, meta: { messageId: "duplicate" } });
    }
    rows.push({ role: "assistant", content: "owner", meta: { messageId: claimed } });
    write(rows);
    appendFileSync(path, ` \t\r\n{broken}\r\n\n${JSON.stringify({ role: "user", content: "last" })}\r`);
    compare();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("re-reads a torn suffix at the previous LF, including a split code point", async () => {
    write([{ role: "user", content: "ok", meta: { messageId: "u" } }]);
    const start = statSync(path).size;
    const tail = { role: "assistant", content: "한😀" };
    const bytes = Buffer.from(JSON.stringify(tail));
    appendFileSync(path, bytes.subarray(0, -4));
    const scan = compare();
    expect(scan.lastCompleteOffset).toBe(start);
    expect(warn).toHaveBeenCalledOnce();
    appendFileSync(path, bytes.subarray(-4));
    const { scanJsonlFile } = await import("../session-jsonl.js");
    const rows: unknown[] = [];
    scanJsonlFile(path, { onRecord: row => rows.push(row), onMalformedLine: () => expect.unreachable() }, scan.lastCompleteOffset);
    expect(rows).toStrictEqual([tail]);
    expect(compare().messageCount).toBe(2);
  });

  it("decodes every split of two, three and four byte characters across successive chunks in one row", () => {
    let text = '{"role":"user","content":"';
    let split = 0;
    for (const char of ["é", "한", "😀"]) {
      for (let byte = 1; byte < Buffer.byteLength(char); byte++) {
        text += "x".repeat(++split * MIB - Buffer.byteLength(text) - byte) + char;
      }
    }
    writeFileSync(path, `${text}"}\r\n${JSON.stringify({ role: "assistant", content: "끝" })}`);
    expect(compare().messageCount).toBe(2);
  });

  it("keeps tool ordering across chunks, CR/LF and intervening schedules", () => {
    const prefix = `${JSON.stringify(calls)}\n`;
    const second = JSON.stringify({ ...result("b"), content: "" });
    const pad = MIB - prefix.length - second.length - 1;
    writeFileSync(path, `${prefix + JSON.stringify({ ...result("b"), content: "x".repeat(pad) })}\r\n`);
    appendFileSync(path, `${JSON.stringify(schedule)}\n${JSON.stringify(result("a"))}`);
    expect(compare().messageCount).toBe(3);
  });

  it("preserves calls missing a name or input and orders their results like the full loader", () => {
    const toolCalls = [{ id: "a" }, { id: "b", name: "read_file" }, { id: "c", input: {} }];
    write([{ ...calls, toolCalls }, result("c"), result("b"), result("a")]);
    expect(sessions.loadSession(ID)).toMatchObject([
      { toolCalls }, { toolUseId: "a" }, { toolUseId: "b" }, { toolUseId: "c" },
    ]);
    expect(compare().messageCount).toBe(4);
    expect(warn).not.toHaveBeenCalled();
  });

  it("matches valid and invalid capture references and clips previews", async () => {
    const capture = sessions.startToolOutputCapture(ID, "a");
    capture.append(Buffer.from("data"));
    const outputArtifact = await capture.finish();
    expect(outputArtifact.status).toBe("complete");
    write([calls, ...["b", "a"].map(id => ({ ...result(id), content: "한".repeat(17000),
      meta: { outputArtifact, serializedStub: true, truncated: {} } }))]);
    compare();
  });

  it("ignores a live journal, recovers its orphan and suppresses a committed partial anywhere", async () => {
    write([{ role: "user", content: "start" }, calls, result("b"), result("b"), result("unknown")]);
    await sessions.beginTurnJournal(ID, 1);
    try {
      await sessions.writeTurnPartial(ID, 1, partial);
      expect(compare().messageCount).toBe(5);
    } finally { sessions.endTurnJournal(ID); }
    expect(compare().messageCount).toBe(5);
    write([{ role: "user", content: "start", meta: { messageId: partial.messageId } }, calls, result("b")]);
    expect(compare().messageCount).toBe(5);
    write([calls, result("a"), result("b"), { role: "assistant", content: "end" }]);
    compare();
  });

  it.each([[], [boundary], [boundary, boundary, calls], [{ role: "user", content: "present" }]].map(rows => ({ rows })))(
    "recovers only the latest checkpoint user after leading boundaries %#", async ({ rows }) => {
      write(rows);
      for (const { compactNum, snapshot } of prepareCheckpoints(10, 2)) {
        writeFileSync(snapshot, [
          JSON.stringify({ role: "user", content: "older" }), "{bad",
          JSON.stringify({ role: "user", content: `last ${compactNum}`, meta: { messageId: "partial" } }),
          JSON.stringify(boundary),
        ].join("\n"));
      }
      await writeTurnInflightRecord(turnInflightPath(dir, ID), { v: 1, startedAt: 1, partial });
      compare();
    },
  );

  it("matches the full loader when a file occupies the checkpoint directory", () => {
    const answer = { role: "assistant", content: "after compaction" };
    write([boundary, answer]);
    const [{ snapshot }] = prepareCheckpoints(1);
    rmdirSync(dirname(snapshot));
    writeFileSync(dirname(snapshot), "not a directory");
    expect(sessions.loadSession(ID)).toMatchObject([boundary, answer]);
    expect(compare().messageCount).toBe(2);
  });

  it("matches the full loader when a checkpoint contains parseable non-message rows", () => {
    write([boundary]);
    const [{ snapshot }] = prepareCheckpoints(1);
    const user = { role: "user", content: "recovered question" };
    writeFileSync(snapshot, [null, user, {}, boundary].map(row => JSON.stringify(row)).join("\n"));
    expect(sessions.loadSession(ID)).toMatchObject([boundary, user]);
    expect(compare().messageCount).toBe(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it("never stats or opens an unused checkpoint, even for the final version check", () => {
    write([{ role: "user", content: "present" }]);
    const [{ snapshot }] = prepareCheckpoints(1);
    writeFileSync(snapshot, JSON.stringify({ role: "user", content: "previous" }));
    expect(compare().messageCount).toBe(1);
    expect(vi.mocked(statSync).mock.calls.filter(([file]) => file === snapshot)).toHaveLength(0);
    expect(vi.mocked(openSync).mock.calls.filter(([file]) => file === snapshot)).toHaveLength(0);
  });

  it.skipIf(process.platform === "win32").each([false, true])(
    "keeps healthy sessions searchable with a looping checkpoint (recovery needed: %s)", async needed => {
      write([needed ? boundary : { role: "user", content: "present" }]);
      const [{ snapshot }] = prepareCheckpoints(1);
      symlinkSync(snapshot, snapshot);
      writeFileSync(join(dir, `${OTHER_ID}.jsonl`), JSON.stringify({ role: "user", content: "healthy" }));
      if (needed) {
        expect(() => sessions.loadSession(ID)).toThrow(expect.objectContaining({ code: "ELOOP" }));
        expect(() => sessions.scanSession(ID, { onMessage: vi.fn() })).toThrow(expect.objectContaining({
          message: expect.stringContaining(ID), cause: expect.objectContaining({ code: "ELOOP" }),
        }));
      } else {
        expect(sessions.loadSession(ID)).toHaveLength(1);
      }
      await sessions.verifyOrRebuildSearchIndex();
      expect(sessions.searchSessions("healthy")).toMatchObject([{ sessionId: OTHER_ID }]);
      if (needed) {
        expect(sessions.searchSessions("summary")).toEqual([]);
        expect(warn).toHaveBeenCalledWith(expect.objectContaining({ sessionId: ID }), expect.stringMatching(/checkpoint/i));
      } else {
        expect(sessions.searchSessions("present")).toMatchObject([{ sessionId: ID }]);
        expect(warn).not.toHaveBeenCalled();
      }
    },
  );

  it.each([false, true])("detects a recovery checkpoint changing during emission (present: %s)", present => {
    write([boundary]);
    const [{ snapshot }] = prepareCheckpoints(1);
    if (present) writeFileSync(snapshot, JSON.stringify({ role: "user", content: "old" }));
    expect(() => sessions.scanSession(ID, { onMessage() {
      writeFileSync(snapshot, JSON.stringify({ role: "user", content: "replacement" }));
    } })).toThrow(/changed/i);
  });

  it.each([
    { store: "standard", open: () => new SessionRepository({ aveDir: dirname(dir) }) },
    { store: "policy-aware", open: () => new WindowsSessionRepository({ aveDir: dirname(dir) }) },
    { store: "recovery-enabled", open: () => new WindowsSessionRepository({
      aveDir: dirname(dir), getSearchIndexPolicy: () => "enabled-with-recovery",
    }) },
  ])("repairs a failed checkpoint on reopen in the $store store", async ({ open }) => {
    sessions = open();
    write([boundary, { role: "assistant", content: "unrecovered" }]);
    const [{ snapshot }] = prepareCheckpoints(1);
    mkdirSync(snapshot);
    writeFileSync(join(dir, `${OTHER_ID}.jsonl`), JSON.stringify({ role: "user", content: "healthy" }));
    expect(() => sessions.loadSession(ID)).toThrow();
    const onMessage = vi.fn();
    expect(() => sessions.scanSession(ID, { onMessage })).toThrow(/checkpoint/i);
    expect(onMessage).not.toHaveBeenCalled();
    const initialScan = vi.spyOn(sessions, "scanSession");
    await sessions.verifyOrRebuildSearchIndex();
    expect(sessions.searchSessions("healthy")).toMatchObject([{ sessionId: OTHER_ID }]);
    expect(sessions.searchSessions("unrecovered")).toEqual([]);
    expect(initialScan).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ sessionId: ID }), expect.stringMatching(/checkpoint/i));
    sessions.closeSearchIndex();

    rmdirSync(snapshot);
    const user = { role: "user", content: "restored question" };
    writeFileSync(snapshot, JSON.stringify(user));
    sessions = open();
    expect(sessions.loadSession(ID)).toMatchObject([boundary, user, { content: "unrecovered" }]);
    expect(compare().messageCount).toBe(3);
    await sessions.verifyOrRebuildSearchIndex();
    expect(sessions.searchSessions(user.content)).toMatchObject([{ sessionId: ID }]);
    expect(sessions.searchSessions("healthy")).toMatchObject([{ sessionId: OTHER_ID }]);
    const scan = vi.spyOn(sessions, "scanSession");
    await sessions.verifyOrRebuildSearchIndex();
    expect(scan).not.toHaveBeenCalled();
  });

  it("keeps healthy rows and pending repairs when a retry rolls back", async () => {
    write([boundary]);
    const [{ snapshot }] = prepareCheckpoints(1);
    mkdirSync(snapshot);
    const other = join(dir, `${OTHER_ID}.jsonl`);
    const healthy = JSON.stringify({ role: "user", content: "healthy" });
    writeFileSync(other, healthy);
    await sessions.verifyOrRebuildSearchIndex();

    rmdirSync(snapshot);
    writeFileSync(snapshot, JSON.stringify({ role: "user", content: "restored question" }));
    writeFileSync(other, JSON.stringify({ role: "user" }));
    await expect(sessions.verifyOrRebuildSearchIndex()).rejects.toThrow(/missing/i);
    expect(sessions.searchSessions("healthy")).toMatchObject([{ sessionId: OTHER_ID }]);
    expect(sessions.searchSessions("restored question")).toEqual([]);

    writeFileSync(other, healthy);
    await sessions.verifyOrRebuildSearchIndex();
    expect(sessions.searchSessions("restored question")).toMatchObject([{ sessionId: ID }]);
  });

  it("preserves exact duplicate ownership after spilling a large id table", () => {
    const large = "x".repeat(1024);
    const rows = Array.from({ length: 16500 }, (_, i) => ({
      role: "user", content: "row", meta: { messageId: large + i },
    }));
    write([{ role: "assistant", content: "legacy" }, ...rows, rows[0], rows[rows.length - 1]]);
    compare();
  });

  it("fails before decoding an oversized row instead of skipping it as corrupt", () => {
    writeFileSync(path, '{"role":"user","content":"');
    const block = Buffer.alloc(MIB, 120);
    for (let i = 0; i < 32; i++) appendFileSync(path, block);
    appendFileSync(path, '"}\n');
    expect(() => sessions.scanSession(ID, { onMessage: vi.fn() })).toThrow(/row exceeds/i);
    expect(warn).not.toHaveBeenCalled();
  });

  it("rejects a journal missing required fields and propagates sidecar read failures", () => {
    write([]);
    const journal = turnInflightPath(dir, ID);
    mkdirSync(join(dir, ID));
    writeFileSync(journal, JSON.stringify({ v: 1 }));
    const scan = () => sessions.scanSession(ID, { onMessage: vi.fn() });
    expect(scan).toThrow(/journal/i);
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    vi.mocked(readFileSync).mockImplementationOnce(() => { throw denied; });
    expect(scan).toThrow(denied);
  });

  it("refuses to publish even a completed prefix when a later search source fails", async () => {
    write([{ role: "user", content: "first transcript" }]);
    writeFileSync(join(dir, `${OTHER_ID}.jsonl`), JSON.stringify({ role: "user" }));
    await expect(sessions.verifyOrRebuildSearchIndex()).rejects.toThrow(/missing/i);
    writeFileSync(join(dir, `${OTHER_ID}.jsonl`), JSON.stringify({ role: "user", content: "second transcript" }));
    await sessions.verifyOrRebuildSearchIndex();
    expect(sessions.searchSessions("transcript")).toHaveLength(2);
  });

  it("detects a journal appearing while its parent is being scanned", () => {
    write([{ role: "user", content: "visible", meta: { messageId: "u" } }]);
    expect(() => sessions.scanSession(ID, { onMessage() {
      mkdirSync(join(dir, ID));
      writeFileSync(turnInflightPath(dir, ID), JSON.stringify({ v: 1, startedAt: 100 }));
    } })).toThrow(/changed/i);
  });

  it("fails explicitly for missing required fields", () => {
    for (const row of [{}, null, { content: "no role" }, { role: "assistant" },
      { role: "tool_result", content: "no call" }, { kind: "schedule-run" }]) {
      write([row]);
      expect(() => sessions.scanSession(ID, { onMessage: vi.fn() })).toThrow(/invalid|missing/i);
    }
  });

  it("rejects invalid identities, missing transcripts and denied reads", () => {
    const scan = (id: string) => sessions.scanSession(id, { onMessage: vi.fn() });
    expect(() => scan("../invalid")).toThrow(/invalid/i);
    expect(() => scan(ID)).toThrow(expect.objectContaining({ code: "ENOENT" }));
    write([{ role: "user", content: "visible" }]);
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    vi.mocked(openSync).mockImplementationOnce(() => { throw denied; });
    expect(() => scan(ID)).toThrow(denied);
  });

  it("rejects impossible byte cursors even when positioned at a torn EOF", async () => {
    const { scanJsonlFile } = await import("../session-jsonl.js");
    writeFileSync(path, '{"role":"user","content":"한"}\n{"role"');
    const size = statSync(path).size;
    for (const offset of [-1, 1.2, 2, size, size + 1, NaN, Infinity, 2 ** 53]) {
      expect(() => scanJsonlFile(path, { onRecord: vi.fn(), onMalformedLine: vi.fn() }, offset)).toThrow(/cursor/i);
    }
  });

  it("rejects replacement during a scan and propagates consumer errors", () => {
    write([{ role: "user", content: "old", meta: { messageId: "u" } }]);
    expect(() => sessions.scanSession(ID, { onMessage: () => { throw new SyntaxError("consumer"); } })).toThrow("consumer");
    expect(() => sessions.scanSession(ID, { onMessage() {
      renameSync(path, `${path}.old`);
      write([{ role: "user", content: "new", meta: { messageId: "u" } }]);
    } })).toThrow(/changed/i);
  });

  it("rebuilds search from normalized rows without opening the live history", async () => {
    write([boundary, schedule, { role: "user", content: [{ type: "text", text: "multipart search" }] },
      calls, result("b"), result("a"), { role: "user", content: "Title" }]);
    const load = vi.spyOn(sessions, "loadSession");
    await sessions.verifyOrRebuildSearchIndex();
    expect(load).not.toHaveBeenCalled();
    expect(sessions.searchSessions("multipart")).toMatchObject([{ sessionId: ID, title: "Title" }]);
    expect(sessions.searchSessions("Daily")).toEqual([]);
  });
});
