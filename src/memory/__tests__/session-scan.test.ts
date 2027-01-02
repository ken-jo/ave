import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { useTempDirs } from "../../__tests__/test-helpers.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { dlpSafeCandidate } from "../../shared/dlp-safe-id.js";
import { isValidSessionId } from "../../shared/session-id.js";
import { scheduleRunKey } from "../../shared/routines-types.js";
import { finishScan } from "../session-jsonl.js";
import { hasTranscriptUser, scanCheckpointSteps, scanSessionRows, scanSessionSteps, type SessionVisitor } from "../session-scan.js";
import { TranscriptProjection } from "../../shared/transcript-projection.js";
import { liveTurnJournals, SessionRepository } from "../session-repository.js";
import { WindowsSessionRepository } from "../session-repository-win32.js";
import { SessionSearchIndex } from "../session-search-index.js";
import { parseTurnInflightRecord, turnInflightPath, writeTurnInflightRecord } from "../session-turn-journal.js";
import { metadataIfReadable } from "../session-metadata-read.js";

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
    vi.unstubAllEnvs();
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

  // Supply the fixture's sidecars and callbacks without adding a scanner entry point to the repository.
  function scanFixture(sessionId: string, visitor: SessionVisitor) {
    if (!isValidSessionId(sessionId)) throw new TypeError("Invalid session id");
    const transcript = join(dir, `${sessionId}.jsonl`);
    const journalPath = turnInflightPath(dir, sessionId);
    const live = liveTurnJournals.has(journalPath);
    function version(file: string) {
      const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
      if (stat) return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.dev}:${stat.ino}`;
    }
    const metadataPath = join(dir, `${sessionId}.meta.json`);
    const versions = new Map([transcript, metadataPath, journalPath].map(file => [file, version(file)]));
    let journal = null;
    if (!live && versions.get(journalPath)) {
      journal = parseTurnInflightRecord(readFileSync(journalPath, "utf8"));
      if (!journal) throw new TypeError("Invalid session journal");
    }
    const checkpoints = metadataIfReadable(sessions.readSessionMetadataStrict(sessionId))?.checkpoints ?? [];
    const latest = checkpoints.reduce((n, item) => Math.max(n, item.compactNum ?? -1), -1);
    let checkpointUser: unknown;
    if (latest >= 0 && !hasTranscriptUser(transcript)) {
      const snapshot = join(dir, ".checkpoints", sessionId, `${latest}.jsonl`);
      versions.set(snapshot, version(snapshot));
      if (versions.get(snapshot)) checkpointUser = finishScan(scanCheckpointSteps(snapshot, sessionId));
    }

    // Derive fixture ids independently so a wrong index or displaced owner fails the comparison.
    function rowId(seed: string | number, taken?: { has(id: string): boolean }) {
      for (let collision = 0; collision < 64; collision++) {
        const id = dlpSafeCandidate(attempt =>
          `row-${sha256Hex(`${sessionId}:${seed}:${collision * 8 + attempt}`).slice(0, 32)}`, 8);
        if (!id) break;
        if (!taken?.has(id)) return id;
      }
      throw new Error("Cannot derive fixture row id");
    }
    const scan = scanSessionRows({
      path: transcript, sessionId, journal, checkpointUser, deriveId: rowId, legacyId: rowId,
      normalizeCapture: row => sessions.rehydrateToolResultArtifacts(sessionId, [row])[0],
    }, visitor);
    if (live !== liveTurnJournals.has(journalPath)
      || [...versions].some(([file, before]) => version(file) !== before)) {
      throw new Error("Session source changed during scan");
    }
    return scan;
  }

  function compare() {
    const expected = sessions.loadSession(ID);
    if (!expected) throw new Error("Missing golden session");
    const schedules = sessions.listScheduleRunRecords(ID);
    const seen: unknown[] = [];
    warn.mockClear();
    vi.mocked(readFileSync).mockClear();
    let count = 0;
    const scan = scanFixture(ID, {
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

  it.each([
    { order: ["a", "b"], lines: [0, 1, 3], mapped: false },
    { order: ["b", "a"], lines: [0, 3, 1], mapped: true },
  ])("maps physical spans by row identity only when results move ($order)", ({ order, lines, mapped }) => {
    write([calls, result(order[0]), schedule, result(order[1])]);
    const origins: number[] = [];
    let mappedRows = 0;
    vi.stubGlobal("Map", class extends Map {
      override set(key: unknown, value: unknown) {
        if (key && typeof key === "object" && "role" in key) mappedRows++;
        return super.set(key, value);
      }
    });
    try {
      scanSessionRows({
        path, sessionId: ID, journal: null, deriveId: String, legacyId: String, normalizeCapture: row => row,
        hooks: { onRow: (_row, _index, origin) => origins.push(origin.line) },
      }, { onMessage() {} });
    } finally { vi.unstubAllGlobals(); }
    expect(origins).toEqual(lines);
    expect(mappedRows > 0).toBe(mapped);
  });

  it("resumes inside one tool row and across reordered physical spans without replay", () => {
    write([calls, result("b"), schedule, result("a")]);
    const projection = new TranscriptProjection(undefined, false, () => ({ reviewed: false }));
    const links: string[] = [], origins: number[] = [];
    const steps = scanSessionSteps({
      path, sessionId: ID, journal: null, deriveId: String, legacyId: String, normalizeCapture: row => row,
    }, { onMessage() {} }, {
      pause: () => false,
      *row(message, index, span) {
        origins.push(span.line);
        yield* projection.foldSteps(message as Record<string, unknown>, index, link => {
          links.push(link.id);
        }, () => true);
        yield;
      },
    });
    let pauses = 0;
    for (const _ of steps) pauses++;
    expect(pauses).toBe(5);
    expect(origins).toEqual([0, 3, 1]);
    expect(links).toEqual(["a", "b", "a", "b"]);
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

  it.skipIf(process.platform === "win32")("ignores a looping checkpoint only while the transcript has a user", async () => {
    write([{ role: "user", content: "present" }]);
    const [{ snapshot }] = prepareCheckpoints(1);
    symlinkSync(snapshot, snapshot);
    expect(compare().messageCount).toBe(1);
    await sessions.verifyOrRebuildSearchIndex();
    expect(sessions.searchSessions("present")).toMatchObject([{ sessionId: ID }]);
    expect(warn).not.toHaveBeenCalled();

    write([boundary]);
    const loop = expect.objectContaining({ code: "ELOOP" });
    expect(() => sessions.loadSession(ID)).toThrow(loop);
    const onMessage = vi.fn();
    expect(() => scanFixture(ID, { onMessage })).toThrow(loop);
    expect(onMessage).not.toHaveBeenCalled();
  });

  it.each([false, true])("detects a recovery checkpoint changing during emission (present: %s)", present => {
    write([boundary]);
    const [{ snapshot }] = prepareCheckpoints(1);
    if (present) writeFileSync(snapshot, JSON.stringify({ role: "user", content: "old" }));
    expect(compare().messageCount).toBe(present ? 2 : 1);
    expect(() => scanFixture(ID, { onMessage() {
      writeFileSync(snapshot, JSON.stringify({ role: "user", content: "replacement" }));
    } })).toThrow(/changed/i);
  });

  it("skips a listed transcript already missing when the full loader reaches it", async () => {
    class ListedRepository extends SessionRepository {
      protected override listSessionJsonlFiles() { return [`${OTHER_ID}.jsonl`, `${ID}.jsonl`]; }
    }
    sessions = new ListedRepository({ aveDir: dirname(dir) });
    write([{ role: "user", content: "remaining" }]);
    expect(() => scanFixture(OTHER_ID, { onMessage: vi.fn() })).toThrow(expect.objectContaining({ code: "ENOENT" }));
    expect(sessions.loadSession(OTHER_ID)).toBeNull();
    expect(sessions.loadSession(ID)).toMatchObject([{ content: "remaining" }]);
    const remove = vi.spyOn(SessionSearchIndex.prototype, "deleteSession");
    await sessions.verifyOrRebuildSearchIndex();
    expect(remove).not.toHaveBeenCalled();
    expect(sessions.searchSessions("remaining")).toMatchObject([{ sessionId: ID }]);
  });

  it("keeps rows published while a boot repair is settling", async () => {
    class PublishingRepository extends SessionRepository {
      publish(sessionId: string) { this.indexSessionForSearch(sessionId); }
    }
    const repository = new PublishingRepository({ aveDir: dirname(dir) });
    sessions = repository;
    write([{ role: "user", content: "original" }]);
    const repair = repository.verifyOrRebuildSearchIndex();
    writeFileSync(join(dir, `${OTHER_ID}.jsonl`), JSON.stringify({ role: "user", content: "additional" }));
    repository.publish(OTHER_ID);
    await repair;
    expect(repository.searchSessions("original")).toMatchObject([{ sessionId: ID }]);
    expect(repository.searchSessions("additional")).toMatchObject([{ sessionId: OTHER_ID }]);
  });

  it("rebuilds namespaced sessions in their own scope from one directory listing", async () => {
    const sessionId = `sub-agent-${ID}`;
    const orphan = `sub-agent-${OTHER_ID}`;
    const list = vi.fn(() => [`${sessionId}.jsonl`, `${orphan}.jsonl`, "deadbeef.jsonl"]);
    class ListedRepository extends SessionRepository {
      protected override listSessionJsonlFiles() { return list(); }
    }
    sessions = new ListedRepository({ aveDir: dirname(dir) });
    writeFileSync(join(dir, `${sessionId}.jsonl`), JSON.stringify({ role: "user", content: "namespaced" }));
    writeFileSync(join(dir, `${sessionId}.meta.json`), JSON.stringify({ sessionKind: "subagent" }));
    writeFileSync(join(dir, `${orphan}.jsonl`), JSON.stringify({ role: "user", content: "orphaned" }));
    writeFileSync(join(dir, "deadbeef.jsonl"), JSON.stringify({ role: "user", content: "malformed" }));

    await sessions.verifyOrRebuildSearchIndex();
    expect(list).toHaveBeenCalledOnce();
    expect(sessions.searchSessions("namespaced", { kind: "subagent" })).toMatchObject([{ sessionId }]);
    expect(sessions.searchSessions("namespaced")).toEqual([]);
    expect(sessions.searchSessions("orphaned")).toEqual([]);
    expect(sessions.searchSessions("malformed", { kind: "all" })).toEqual([]);
  });

  it.each([
    { store: "standard", operation: "boot" },
    { store: "standard", operation: "detach" },
    { store: "policy-aware", operation: "boot" },
    { store: "policy-aware", operation: "detach" },
    { store: "recovery-enabled", operation: "boot" },
  ])("matches full-loader rebuild failure on $store $operation", async ({ store, operation }) => {
    const aveDir = dirname(dir);
    const firstId = "00000000-1111-4222-8333-444444444444";
    // Make the failure second regardless of the filesystem's enumeration order.
    class OrderedRepository extends SessionRepository {
      protected override listSessionJsonlFiles() { return super.listSessionJsonlFiles().sort(); }
    }
    sessions = store === "standard" ? new OrderedRepository({ aveDir }) : new WindowsSessionRepository({
      aveDir, getSearchIndexPolicy: () => store === "recovery-enabled" ? "enabled-with-recovery" : "enabled",
    });
    writeFileSync(join(dir, `${firstId}.jsonl`), JSON.stringify({ role: "user", content: "earlier" }));
    write([boundary]);
    const [{ snapshot }] = prepareCheckpoints(1);
    writeFileSync(snapshot, JSON.stringify({ role: "user", content: "question" }));
    const later = join(dir, `${OTHER_ID}.jsonl`);
    writeFileSync(later, JSON.stringify({ role: "user", content: "later" }));

    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const denied = Object.assign(new Error("checkpoint denied"), { code: "EACCES" });
    vi.mocked(readFileSync).mockImplementation((file, options) => {
      if (file === snapshot) throw denied;
      return fs.readFileSync(file, options);
    });
    vi.mocked(openSync).mockImplementation((...args) => {
      if (args[0] === snapshot) throw denied;
      return fs.openSync(...args);
    });
    try {
      expect(() => scanFixture(ID, { onMessage: vi.fn() })).toThrow(denied);
      expect(() => sessions.loadSession(ID)).toThrow(denied);
      if (operation === "detach") {
        await expect(sessions.detachSessionsFromProject(aveDir)).rejects.toMatchObject({
          code: "SESSION_SEARCH_INDEX_REPAIR_FAILED", cause: denied,
        });
      } else if (store === "recovery-enabled") {
        await expect(sessions.verifyOrRebuildSearchIndex()).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith({ error: denied }, "could not update session search index state");
      } else {
        await expect(sessions.verifyOrRebuildSearchIndex()).rejects.toBe(denied);
      }
      expect(vi.mocked(readFileSync).mock.calls.some(([file]) => file === later)).toBe(false);
      expect(vi.mocked(openSync).mock.calls.some(([file]) => file === later)).toBe(false);
    } finally {
      vi.mocked(readFileSync).mockReset();
      vi.mocked(openSync).mockReset();
    }

    // Inspect the committed rows without triggering another policy admission.
    const index = new SessionSearchIndex(aveDir);
    expect(index.open()).toBe(true);
    try {
      expect(index.rowCount()).toBe(0);
    } finally {
      index.close();
    }

    if (store === "standard") {
      await sessions.saveSession(OTHER_ID, [{ role: "user", content: "later" }]);
      sessions.closeSearchIndex();
      sessions = new OrderedRepository({ aveDir });
    }
    await sessions.verifyOrRebuildSearchIndex();
    expect(sessions.searchSessions("earlier")).toMatchObject([{ sessionId: firstId }]);
    expect(sessions.searchSessions("question")).toMatchObject([{ sessionId: ID }]);
    expect(sessions.searchSessions("later")).toMatchObject([{ sessionId: OTHER_ID }]);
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
    expect(() => scanFixture(ID, { onMessage: vi.fn() })).toThrow(/row exceeds/i);
    expect(warn).not.toHaveBeenCalled();
  });

  it("rejects a journal missing required fields and propagates sidecar read failures", () => {
    write([]);
    const journal = turnInflightPath(dir, ID);
    mkdirSync(join(dir, ID));
    writeFileSync(journal, JSON.stringify({ v: 1 }));
    const scan = () => scanFixture(ID, { onMessage: vi.fn() });
    expect(scan).toThrow(/journal/i);
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    vi.mocked(readFileSync).mockImplementationOnce(() => { throw denied; });
    expect(scan).toThrow(denied);
  });

  it("detects a journal appearing while its parent is being scanned", () => {
    write([{ role: "user", content: "visible", meta: { messageId: "u" } }]);
    expect(() => scanFixture(ID, { onMessage() {
      mkdirSync(join(dir, ID));
      writeFileSync(turnInflightPath(dir, ID), JSON.stringify({ v: 1, startedAt: 100 }));
    } })).toThrow(/changed/i);
  });

  it("fails explicitly for missing required fields", () => {
    for (const row of [{}, null, { content: "no role" }, { role: "assistant" },
      { role: "tool_result", content: "no call" }, { kind: "schedule-run" }]) {
      write([row]);
      expect(() => scanFixture(ID, { onMessage: vi.fn() })).toThrow(/invalid|missing/i);
    }
  });

  it("rejects invalid identities, missing transcripts and denied reads", () => {
    const scan = (id: string) => scanFixture(id, { onMessage: vi.fn() });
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
    expect(() => scanFixture(ID, { onMessage: () => { throw new SyntaxError("consumer"); } })).toThrow("consumer");
    expect(() => scanFixture(ID, { onMessage() {
      renameSync(path, `${path}.old`);
      write([{ role: "user", content: "new", meta: { messageId: "u" } }]);
    } })).toThrow(/changed/i);
  });

  it.each([
    { store: "standard", operation: "boot" },
    { store: "standard", operation: "detach" },
    { store: "policy-aware", operation: "boot" },
    { store: "policy-aware", operation: "detach" },
  ])("uses the full loader despite an invalid orphan journal during $store $operation", async ({ store, operation }) => {
    const aveDir = dirname(dir);
    if (store === "policy-aware") {
      sessions = new WindowsSessionRepository({ aveDir, getSearchIndexPolicy: () => "enabled" });
    }
    write([{ role: "user", content: "searchable question" }]);
    mkdirSync(join(dir, ID));
    writeFileSync(turnInflightPath(dir, ID), "{broken");
    expect(() => scanFixture(ID, { onMessage: vi.fn() })).toThrow(/journal/i);
    const load = vi.spyOn(sessions, "loadSession");
    if (operation === "boot") await sessions.verifyOrRebuildSearchIndex();
    else await sessions.detachSessionsFromProject(aveDir);
    expect(load).toHaveBeenCalledWith(ID);
    expect(sessions.searchSessions("searchable")).toMatchObject([{ sessionId: ID }]);
  });

  it("rebuilds the same search row through the live loader", async () => {
    write([boundary, schedule, { role: "user", content: [{ type: "text", text: "multipart search" }] },
      calls, result("b"), result("a"), { role: "user", content: "Title" }]);
    expect(compare().messageCount).toBe(6);
    const load = vi.spyOn(sessions, "loadSession");
    const upsert = vi.spyOn(SessionSearchIndex.prototype, "upsertSessionAdmitted");
    await sessions.saveSessionMetadata(ID, { sessionKind: "main", projectRoot: dir });
    expect(load).toHaveBeenCalledWith(ID);
    expect(upsert).toHaveBeenCalledOnce();
    const [[expected]] = upsert.mock.calls;
    sessions.closeSearchIndex();
    new SessionSearchIndex(dirname(dir)).discard();
    load.mockClear();
    upsert.mockClear();
    const rebuild = vi.spyOn(SessionSearchIndex.prototype, "writeRebuiltSessions");
    await sessions.verifyOrRebuildSearchIndex();
    expect(load).toHaveBeenCalledWith(ID);
    expect(upsert).not.toHaveBeenCalled();
    expect(rebuild).toHaveBeenCalledOnce();
    expect([...rebuild.mock.calls[0][0]()]).toStrictEqual([expected]);
    expect(sessions.searchSessions("multipart")).toMatchObject([{ sessionId: ID, title: "Title" }]);
    expect(sessions.searchSessions("Daily")).toEqual([]);
  });
});
