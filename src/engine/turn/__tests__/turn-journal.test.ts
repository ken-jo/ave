import { mkdtempSync, readFileSync } from "node:fs";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationHistory } from "../../conversation-history.js";
import { MemoryManager } from "../../../memory/memory-manager.js";
import { turnInflightPath } from "../../../memory/session-turn-journal.js";
import { TurnJournal, interruptRunningTurnsForExit, isHostExitAbort, onlyReadsFiles, registerRunningTurn } from "../turn-journal.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, fsyncSync: vi.fn(actual.fsyncSync), writeFileSync: vi.fn(actual.writeFileSync) };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const operations = { ...actual, open: vi.fn(actual.open), rename: vi.fn(actual.rename) };
  return { ...operations, default: operations };
});

const SESSION = "7a7a7a7a-1111-2222-3333-444444444444";

function fakeStore() {
  return {
    sessions: {
      appendSessionProgress: vi.fn(async () => "appended" as const),
      beginTurnJournal: vi.fn(async () => undefined),
      writeTurnPartial: vi.fn(async (_session: string, _startedAt: number, _partial: unknown) => undefined),
      endTurnJournal: vi.fn(),
      clearTurnJournal: vi.fn(),
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("TurnJournal partial snapshots", () => {
  it("writes at most one snapshot per interval however many deltas arrive, rendering only when it writes", async () => {
    vi.useFakeTimers();
    let now = 10_000;
    const store = fakeStore();
    const journal = new TurnJournal(store as never, SESSION, new ConversationHistory(), { partialIntervalMs: 1_000, now: () => now });
    await journal.begin();
    let text = "";
    const render = vi.fn(() => ({ content: text }));

    for (let i = 0; i < 300; i += 1) {
      text += "x";
      journal.notePartial(render);
      now += 10;
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(store.sessions.writeTurnPartial.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(store.sessions.writeTurnPartial.mock.calls.length).toBeLessThanOrEqual(4);
    expect(render.mock.calls.length).toBe(store.sessions.writeTurnPartial.mock.calls.length);
    // Throttled recovery may lose at most one snapshot interval of text.
    const last = store.sessions.writeTurnPartial.mock.calls.at(-1)![2] as { content: string };
    expect(text.length - last.content.length).toBeLessThanOrEqual(100);
  });

  it("files every snapshot of a round under the id its committed row will carry", async () => {
    vi.useFakeTimers();
    const store = fakeStore();
    const history = new ConversationHistory();
    const journal = new TurnJournal(store as never, SESSION, history, { partialIntervalMs: 1 });
    await journal.begin();
    journal.notePartial(() => ({ content: "a" }));
    await vi.advanceTimersByTimeAsync(5);
    const roundId = journal.currentRoundRowId();
    expect((store.sessions.writeTurnPartial.mock.calls[0][2] as { messageId: string }).messageId).toBe(roundId);
    history.append({ role: "assistant", content: "a", meta: { messageId: roundId } });
    expect(journal.currentRoundRowId()).not.toBe(roundId);
  });

  it("clears a superseded snapshot only after the row replacing it was appended", async () => {
    const order: string[] = [];
    const store = {
      sessions: {
        appendSessionProgress: vi.fn(async () => { order.push("append"); return "appended" as const; }),
        beginTurnJournal: vi.fn(async () => {}),
        writeTurnPartial: vi.fn((_s: string, _t: number, partial: unknown) => { order.push(partial ? "snapshot" : "clear"); }),
        endTurnJournal: vi.fn(),
        clearTurnJournal: vi.fn(),
      },
    };
    const history = new ConversationHistory();
    const journal = new TurnJournal(store as never, SESSION, history, { partialIntervalMs: 0 });
    await journal.begin();
    journal.notePartial(() => ({ content: "부분" }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    history.append({ role: "assistant", content: "오류", meta: { systemNotice: "stream-error" } });
    await journal.settled();
    expect(order).toEqual(["snapshot", "append", "clear"]);
    await journal.end();
    expect(store.sessions.endTurnJournal).toHaveBeenCalledWith(SESSION);
  });

  it("retains a partial when the replacing row and final transcript sync both fail", async () => {
    vi.useFakeTimers();
    const store = fakeStore();
    store.sessions.appendSessionProgress.mockRejectedValue(Object.assign(new Error("write denied"), { code: "EACCES" }));
    const history = new ConversationHistory();
    const journal = new TurnJournal(store, SESSION, history, { partialIntervalMs: 0 });
    await journal.begin();
    journal.notePartial(() => ({ content: "saved partial" }));
    await vi.advanceTimersByTimeAsync(1);
    history.append({ role: "assistant", content: "stream failed", meta: { systemNotice: "stream-error" } });
    await journal.end();
    expect(store.sessions.writeTurnPartial).toHaveBeenCalledTimes(1);
    expect(store.sessions.writeTurnPartial.mock.calls[0][2]).toMatchObject({ content: "saved partial" });
    expect(store.sessions.endTurnJournal).toHaveBeenCalledWith(SESSION);
    expect(store.sessions.clearTurnJournal).not.toHaveBeenCalled();
  });

  it("removes the recovery sidecar only after the final transcript sync succeeds", async () => {
    const store = fakeStore();
    const history = new ConversationHistory();
    const journal = new TurnJournal(store, SESSION, history);
    await journal.begin();
    history.append({ role: "assistant", content: "complete" });
    await journal.end();
    expect(store.sessions.clearTurnJournal).toHaveBeenCalledWith(SESSION);
    expect(store.sessions.appendSessionProgress.mock.invocationCallOrder.at(-1)).toBeLessThan(store.sessions.endTurnJournal.mock.invocationCallOrder[0]);
    expect(store.sessions.endTurnJournal.mock.invocationCallOrder[0]).toBeLessThan(store.sessions.clearTurnJournal.mock.invocationCallOrder[0]);
  });
});

describe("TurnJournal rounds that only read files", () => {
  const round = (...names: string[]) => ({
    role: "assistant" as const, content: "", toolCalls: names.map((name, index) => ({ id: `call-${index}`, name, input: {} })),
  });
  const result = (i: number) => ({
    role: "tool_result" as const, toolUseId: `call-${i}`, toolName: "read_file", content: `result-${i}`,
  });
  const openJournal = async (ack?: (attempt: number) => Promise<"appended" | "rewritten" | "unchanged">) => {
    const store = fakeStore();
    const history = new ConversationHistory();
    const rows: number[] = [];
    store.sessions.appendSessionProgress.mockImplementation((async (_session: string, read: () => unknown[]) => {
      rows.push(read().length);
      return ack ? ack(rows.length) : "appended";
    }) as never);
    const journal = new TurnJournal(store as never, SESSION, history);
    await journal.begin();
    return { history, journal, rows };
  };

  it("writes the calls with their first result, and everything before settled resolves", async () => {
    vi.useFakeTimers();
    const { history, journal, rows } = await openJournal();
    history.append(round("read_file", "grep_files"));
    await vi.advanceTimersByTimeAsync(0);
    expect(rows).toEqual([]);
    history.append({ role: "tool_result", toolUseId: "call-0", toolName: "read_file", content: "text" });
    await vi.advanceTimersByTimeAsync(0);
    expect(rows).toEqual([2]);
    history.append(round("read_file"));
    await journal.settled();
    expect(rows.at(-1)).toBe(3);
  });

  it("shares a successful write across out-of-order siblings but still performs the final sync", async () => {
    const { history, journal, rows } = await openJournal(async () => "rewritten");
    history.append(round(...Array(6).fill("read_file")));
    const waits = [5, 0, 4, 1, 3, 2].map((i) => {
      history.appendToolResult(result(i));
      return journal.settled();
    });
    await Promise.all(waits);
    expect(rows).toEqual([7]);
    expect(history.getMessages().slice(1).map((m) => m.content)).toEqual(
      [0, 1, 2, 3, 4, 5].map((i) => result(i).content),
    );
    await journal.end();
    expect(rows).toEqual([7, 7]);
  });

  it("waits for a sibling inserted before an earlier result after the locked read", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const read = [deferred<void>(), deferred<void>()];
    const { history, journal, rows } = await openJournal(async (attempt) => {
      read[attempt - 1].resolve();
      await (attempt === 1 ? first : second).promise;
      return "appended";
    });
    history.append(round("read_file", "read_file"));
    history.appendToolResult(result(1));
    await read[0].promise;
    expect(rows).toEqual([2]);
    history.appendToolResult(result(0));
    const done = vi.fn();
    const pending = journal.settled().then(done);
    first.resolve();
    await read[1].promise;
    expect(rows).toEqual([2, 3]);
    expect(done).not.toHaveBeenCalled();
    second.resolve();
    await pending;
    expect(done).toHaveBeenCalledOnce();
  });

  it.each(["failure", "unchanged"])("retries a queued result after %s", async (reason) => {
    const { history, journal, rows } = await openJournal(async (attempt) => {
      if (attempt > 1) return "appended";
      if (reason === "failure") throw new Error("append failed");
      return "unchanged";
    });
    history.append(round("read_file"));
    history.appendToolResult(result(0));
    await journal.settled();
    expect(rows).toEqual([2, 2]);
  });

  it("does not infer coverage from a save that skipped the history callback", async () => {
    const store = fakeStore();
    const history = new ConversationHistory();
    const journal = new TurnJournal(store, SESSION, history);
    await journal.begin();
    history.append(round("read_file"));
    history.appendToolResult(result(0));
    await journal.settled();
    expect(store.sessions.appendSessionProgress).toHaveBeenCalledTimes(2);
  });

  it.each([3, 32])("retains %i mixed results and the partial sidecar on interruption", async (count) => {
    const dir = mkdtempSync(join(tmpdir(), "ave-journal-interrupted-"));
    const mm = new MemoryManager({ aveDir: dir });
    const history = new ConversationHistory();
    try {
      history.append({ role: "user", content: `read ${count} files` });
      await mm.sessions.saveSession(SESSION, history.getMessages());
      const journal = new TurnJournal(mm, SESSION, history, { partialIntervalMs: 0 });
      await journal.begin();
      const progress = vi.spyOn(mm.sessions, "appendSessionProgress");
      history.append(round(...Array(count).fill("read_file")));
      const results = Array.from({ length: count }, (_, i) => {
        if (i % 3 === 1) return { ...result(i), content: "denied", isError: true };
        if (i % 3 === 2) return { ...result(i), content: "stopped", isError: true, meta: { toolDisplay: { cancelled: true } } };
        return result(i);
      });
      const order = count === 3 ? [1, 0, 2] : [...results.keys()].reverse();
      const waits = order.map((i) => {
        history.appendToolResult(results[i]);
        return journal.settled();
      });
      vi.useFakeTimers();
      journal.notePartial(() => ({ content: "partial response" }));
      vi.advanceTimersByTime(0);
      vi.useRealTimers();
      await Promise.all([...waits, journal.settled()]);
      expect(progress).toHaveBeenCalledTimes(1);
      mm.sessions.endTurnJournal(SESSION);
      const recovered = mm.sessions.loadSession(SESSION)?.slice(2);
      expect(recovered).toMatchObject([
        ...results,
        { content: "partial response", meta: { interruptedBy: "host-exit" } },
      ]);
      for (let i = 0; i < count; i++) {
        if (i % 3 === 0) expect(recovered?.[i]).not.toMatchObject({ isError: true });
        if (i % 3 === 1) expect(recovered?.[i]).not.toMatchObject({ meta: { toolDisplay: { cancelled: true } } });
      }
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("does not keep the calls of a slow read in memory, nor past the end of the turn", async () => {
    vi.useFakeTimers();
    const { history, journal, rows } = await openJournal();
    history.append(round("read_document"));
    await vi.advanceTimersByTimeAsync(250);
    expect(rows).toEqual([1]);
    history.append(round("read_file"));
    await journal.end();
    expect(rows).toEqual([1, 2, 2]);
  });

  it.each([["bash"], ["write_file"], ["read_file", "bash"], ["mcp_reader"]])("writes %s before it runs", async (...names) => {
    const { history, rows } = await openJournal();
    history.append(round(...names));
    await vi.waitFor(() => expect(rows).toEqual([1]), { timeout: 100, interval: 1 });
    expect(onlyReadsFiles(round(...names).toolCalls)).toBe(false);
  });
});

describe("what a request and a change wait for", () => {
  const answer = (...names: string[]) => ({
    role: "assistant" as const, content: "", toolCalls: names.map((name, index) => ({ id: `call-${index}`, name, input: {} })),
  });
  const result = (toolName: string) => ({ role: "tool_result" as const, toolUseId: "call-0", toolName, content: "text" });
  const settledNow = async (waiting: Promise<void>): Promise<boolean> => {
    let done = false;
    void waiting.then(() => { done = true; });
    await new Promise((resolve) => setImmediate(resolve));
    return done;
  };
  const held = () => {
    const store = fakeStore();
    const history = new ConversationHistory();
    const order: string[] = [];
    const mark = deferred<void>();
    const append = deferred<"appended">();
    store.sessions.beginTurnJournal.mockImplementation((async () => { await mark.promise; order.push("mark"); }) as never);
    store.sessions.appendSessionProgress.mockImplementation((async (_session: string, read: () => unknown[]) => {
      const rows = read().length;
      await append.promise;
      order.push(`rows ${rows}`);
      return "appended";
    }) as never);
    return { store, history, order, mark, append, journal: new TurnJournal(store as never, SESSION, history) };
  };

  it("sends the next request while the rows of a read are written, and holds a change until the mark and all rows are", async () => {
    const { history, order, mark, append, journal } = held();
    journal.begin();
    for (let round = 0; round < 3; round += 1) {
      history.append(answer("read_file"));
      history.append(result("read_file"));
      expect(await settledNow(journal.settledUnlessOnlyRead())).toBe(true);
    }
    expect(order).toEqual([]);
    history.append(answer("write_file"));
    const change = journal.settled();
    expect(await settledNow(change)).toBe(false);
    mark.resolve();
    expect(await settledNow(change)).toBe(false);
    expect(order).toEqual(["mark"]);
    append.resolve("appended");
    await change;
    expect(order[0]).toBe("mark");
    expect(order.at(-1)).toBe("rows 7");
  });

  it.each(["bash", "write_file", "web_fetch", "move_file"])("holds the next request until the result of %s is written", async (name) => {
    const { history, mark, append, journal } = held();
    mark.resolve();
    journal.begin();
    for (const names of [[name], ["read_file", name]]) {
      history.append(answer(...names));
      history.append(result(name));
      expect(await settledNow(journal.settledUnlessOnlyRead())).toBe(false);
    }
    append.resolve("appended");
    await journal.settledUnlessOnlyRead();
  });

  it("holds the next request for what a person wrote after a read", async () => {
    const { history, mark, append, journal } = held();
    mark.resolve();
    journal.begin();
    history.append(answer("read_file"));
    history.append(result("read_file"));
    expect(await settledNow(journal.settledUnlessOnlyRead())).toBe(true);
    history.append({ role: "user", content: "and this too" });
    expect(await settledNow(journal.settledUnlessOnlyRead())).toBe(false);
    append.resolve("appended");
    await journal.settledUnlessOnlyRead();
  });

  it("writes nothing more and closes once when the mark could not be written", async () => {
    const { store, history, journal } = held();
    store.sessions.beginTurnJournal.mockImplementation((async () => { throw new Error("full"); }) as never);
    journal.begin();
    history.append(answer("read_file"));
    await journal.settled();
    history.append(result("read_file"));
    await journal.end();
    expect(store.sessions.appendSessionProgress).not.toHaveBeenCalled();
    expect(store.sessions.endTurnJournal).not.toHaveBeenCalled();
  });
});

describe("running turns on quit", () => {
  it("aborts each running turn with a host-exit reason and reports when they settled", async () => {
    const reasons: unknown[] = [];
    const a = registerRunningTurn((reason) => { reasons.push(reason); setTimeout(() => a.settle(), 5); });
    const b = registerRunningTurn((reason) => { reasons.push(reason); b.settle(); });
    await expect(interruptRunningTurnsForExit(1_000)).resolves.toEqual({ turns: 2, settled: true });
    expect(reasons.every(isHostExitAbort)).toBe(true);
  });

  it("gives up at the deadline rather than holding the quit", async () => {
    vi.useFakeTimers();
    const stuck = registerRunningTurn(() => undefined);
    try {
      const quit = interruptRunningTurnsForExit(50);
      const settled = vi.fn();
      void quit.then(settled);
      await vi.advanceTimersByTimeAsync(49);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(quit).resolves.toEqual({ turns: 1, settled: false });
    } finally {
      stuck.settle();
    }
  });
});

describe("append cost on a 60-round turn", () => {
  it("appends only new rows and writes one durable sidecar per snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-journal-cost-"));
    const mm = new MemoryManager({ aveDir: dir });
    const history = new ConversationHistory();
    const sessionsDir = join(dir, "sessions");
    const transcript = join(sessionsDir, `${SESSION}.jsonl`);
    const snapshot = turnInflightPath(sessionsDir, SESSION);
    const actualAsync = await vi.importActual<typeof fsPromises>("node:fs/promises");
    const open = vi.mocked(fsPromises.open);
    const rename = vi.mocked(fsPromises.rename);
    const syncFsync = vi.mocked(fs.fsyncSync);
    const syncWrite = vi.mocked(fs.writeFileSync);
    const appendBytes: number[] = [];
    const snapshotBytes: number[] = [];
    const snapshotOperations: string[] = [];
    let appendSyncs = 0;

    try {
      for (let i = 0; i < 200; i += 1) {
        history.append({ role: i % 2 === 0 ? "user" : "assistant", content: `prior ${i} ${"y".repeat(2_000)}` });
      }
      history.append({ role: "user", content: "60 라운드 작업" });
      await mm.sessions.saveSession(SESSION, history.getMessages());
      const initial = readFileSync(transcript);
      syncFsync.mockClear();
      syncWrite.mockClear();
      rename.mockClear();
      rename.mockImplementation(async (from, to) => {
        await actualAsync.rename(from, to);
        if (to === snapshot) snapshotOperations.push("rename");
      });
      open.mockImplementation(async (...args) => {
        const handle = await actualAsync.open(...args);
        const [path, flags] = args;
        if (path === transcript) {
          const append = handle.appendFile.bind(handle);
          handle.appendFile = async (data, options) => {
            if (!Buffer.isBuffer(data)) throw new TypeError("Expected encoded transcript bytes");
            await append(data, options);
            appendBytes.push(data.length);
          };
          const datasync = handle.datasync.bind(handle);
          handle.datasync = async () => {
            await datasync();
            appendSyncs++;
          };
        } else if (path === dirname(snapshot) && flags === "r") {
          const sync = handle.sync.bind(handle);
          handle.sync = async () => {
            await sync();
            snapshotOperations.push("directory fsync");
          };
        } else if (typeof path === "string" && dirname(path) === dirname(snapshot) && flags === "wx") {
          const write = handle.writeFile.bind(handle);
          handle.writeFile = async (data, options) => {
            if (typeof data !== "string") throw new TypeError("Expected snapshot text");
            await write(data, options);
            snapshotBytes.push(Buffer.byteLength(data));
            snapshotOperations.push("write");
          };
          const sync = handle.sync.bind(handle);
          handle.sync = async () => {
            await sync();
            snapshotOperations.push("file fsync");
          };
        }
        return handle;
      });

      const outcomes = [];
      const expectedRows = [];
      for (let round = 0; round < 60; round += 1) {
        const assistant = history.append({
          role: "assistant",
          content: `round ${round} ${"z".repeat(1_500)}`,
          toolCalls: [{ id: `call-${round}`, name: "bash", input: { command: "ls" } }],
        });
        const result = history.append({ role: "tool_result", toolUseId: `call-${round}`, toolName: "bash", content: "o".repeat(4_000) });
        expectedRows.push(assistant, result);
        outcomes.push(await mm.sessions.appendSessionProgress(SESSION, history.getMessages()));
      }
      const snapshotCount = 20;
      const partialText = "w".repeat(20_000);
      const publicationOrder = ["write", "file fsync", "rename"];
      if (process.platform !== "win32") publicationOrder.push("directory fsync");
      for (let round = 1; round <= snapshotCount; round += 1) {
        snapshotOperations.length = 0;
        await mm.sessions.writeTurnPartial(SESSION, 1, { messageId: "p", content: `${round}: ${partialText}`, updatedAt: round });
        expect(snapshotOperations, `snapshot ${round}`).toEqual(publicationOrder);
      }

      expect(outcomes).toEqual(Array(60).fill("appended"));
      expect(appendBytes).toHaveLength(60);
      expect(appendSyncs).toBe(60);
      expect(snapshotBytes).toHaveLength(snapshotCount);
      expect(rename.mock.calls.map(([, destination]) => destination)).toEqual(Array(snapshotCount).fill(snapshot));
      expect(syncWrite).not.toHaveBeenCalled();
      expect(syncFsync).not.toHaveBeenCalled();

      const current = readFileSync(transcript);
      expect(current.subarray(0, initial.length)).toEqual(initial);
      const added = current.subarray(initial.length).toString("utf8").trimEnd().split("\n");
      expect(added).toHaveLength(expectedRows.length);
      for (const [index, row] of added.entries()) {
        const expected = expectedRows[index];
        expect(JSON.parse(row)).toMatchObject({
          role: expected.role,
          content: expected.content,
          meta: { messageId: expected.meta.messageId },
        });
        expect(Buffer.byteLength(row) + 1).toBeLessThanOrEqual(Buffer.byteLength(String(expected.content)) + 512);
      }
      expect(appendBytes.reduce((sum, bytes) => sum + bytes, 0)).toBe(current.length - initial.length);
      for (const bytes of snapshotBytes) {
        expect(bytes).toBeLessThanOrEqual(Buffer.byteLength(partialText) + 256);
      }

      const recovered = mm.sessions.loadSession(SESSION)?.at(-1);
      expect(recovered).toMatchObject({
        meta: { messageId: "p", createdAt: snapshotCount, interrupted: true, interruptedBy: "host-exit" },
      });
      expect(recovered).toMatchObject({ content: `${snapshotCount}: ${partialText}` });
      await mm.sessions.saveSession(SESSION, history.getMessages());
      expect(new Set((mm.sessions.loadSession(SESSION) as Array<{ meta: { messageId: string } }>).map((m) => m.meta.messageId)).size)
        .toBe(history.length);
    } finally {
      open.mockRestore();
      rename.mockRestore();
      await cleanupTmpDir(dir);
    }
  });
});

describe("parallel result append cost", () => {
  it("propagates transcript durability failures instead of reporting a successful append", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-result-durability-"));
    const mm = new MemoryManager({ aveDir: dir });
    const history = new ConversationHistory();
    const failure = Object.assign(new Error("transcript durability failed"), { code: "EIO" });
    const actualAsync = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const open = vi.mocked(fsPromises.open);
    const datasync = vi.fn(async () => { throw failure; });
    try {
      history.append({ role: "user", content: "persist this turn" });
      await mm.sessions.saveSession(SESSION, history.getMessages());
      const path = join(dir, "sessions", SESSION + ".jsonl");
      open.mockImplementation(async (...args) => {
        const handle = await actualAsync.open(...args);
        if (args[0] === path) handle.datasync = datasync;
        return handle;
      });
      history.append({ role: "assistant", content: "new progress" });
      await expect(mm.sessions.appendSessionProgress(SESSION, history.getMessages())).rejects.toBe(failure);
      expect(datasync).toHaveBeenCalledTimes(1);
    } finally {
      open.mockRestore();
      await cleanupTmpDir(dir);
    }
  });

  it("keeps both completion orders within the new-result byte budget with no synchronous writes", async () => {
    const measure = async (reversed: boolean) => {
      const dir = mkdtempSync(join(tmpdir(), "ave-result-order-"));
      const mm = new MemoryManager({ aveDir: dir });
      const history = new ConversationHistory();
      for (let i = 0; i < 200; i++) {
        history.append({ role: i % 2 === 0 ? "user" : "assistant", content: "p".repeat(2_000) });
      }
      history.append({ role: "user", content: "six parallel calls" });
      const calls = Array.from({ length: 6 }, (_, i) => ({ id: "call-" + i, name: "read_file", input: {} }));
      history.append({ role: "assistant", content: "", toolCalls: calls });
      await mm.sessions.saveSession(SESSION, history.getMessages());
      const journal = new TurnJournal(mm, SESSION, history);
      await journal.begin();
      const path = join(dir, "sessions", SESSION + ".jsonl");
      const initial = readFileSync(path);
      let previous = initial;
      let priorContentReads = 0;
      // Row IDs may be read, but already-persisted content must not be reprocessed.
      const restoreContents: Array<() => void> = [];
      const trackPersistedContent = (message: { content: unknown }) => {
        const descriptor = Object.getOwnPropertyDescriptor(message, "content")!;
        const content = message.content;
        Object.defineProperty(message, "content", {
          configurable: true,
          enumerable: true,
          get: () => { priorContentReads++; return content; },
        });
        restoreContents.push(() => { Object.defineProperty(message, "content", descriptor); });
      };
      for (const message of history.getMessages()) trackPersistedContent(message);
      const writes: Array<{ payload: Buffer; durable: boolean }> = [];
      let asyncSyncs = 0;
      const actualAsync = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      const open = vi.mocked(fsPromises.open).mockImplementation(async (...args) => {
        const handle = await actualAsync.open(...args);
        if (args[0] !== path) return handle;
        const appendFile = handle.appendFile.bind(handle);
        const datasync = handle.datasync.bind(handle);
        const pending: typeof writes = [];
        handle.appendFile = async (...appendArgs) => {
          const [data, options] = appendArgs;
          const encoding = typeof options === "string" ? options : options?.encoding;
          if (typeof data !== "string" && !ArrayBuffer.isView(data)) {
            throw new TypeError("Expected transcript text or bytes");
          }
          const payload = typeof data === "string"
            ? Buffer.from(data, encoding ?? "utf8")
            : Buffer.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
          await appendFile(...appendArgs);
          const write = { payload, durable: false };
          writes.push(write);
          pending.push(write);
        };
        handle.datasync = async () => {
          await datasync();
          asyncSyncs++;
          for (const write of pending) write.durable = true;
        };
        return handle;
      });
      const progress = vi.spyOn(mm.sessions, "appendSessionProgress");
      let syncFsyncMs = 0;
      const { fsyncSync: fsync } = await vi.importActual<typeof import("node:fs")>("node:fs");
      const syncFsync = vi.mocked(fs.fsyncSync).mockClear().mockImplementation((fd) => {
        const start = performance.now();
        try { return fsync(fd); } finally { syncFsyncMs += performance.now() - start; }
      });
      const syncWrite = vi.mocked(fs.writeFileSync).mockClear();
      const delay = monitorEventLoopDelay({ resolution: 1 });
      delay.enable();
      await new Promise((resolve) => setTimeout(resolve, 5));
      const started = performance.now();
      try {
        const completionOrder = reversed ? [...calls].reverse() : calls;
        for (const [index, call] of completionOrder.entries()) {
          const content = call.id + ":" + "r".repeat(512);
          const result = history.appendToolResult({ role: "tool_result", toolUseId: call.id, content });
          await journal.settled();
          const current = readFileSync(path);
          expect(current.subarray(0, previous.length).equals(previous)).toBe(true);
          const added = current.subarray(previous.length);
          expect(JSON.parse(added.toString("utf8"))).toMatchObject({
            role: "tool_result", toolUseId: call.id, content,
            meta: { messageId: result.meta.messageId },
          });
          expect(writes).toHaveLength(index + 1);
          expect(writes[index].payload.equals(added)).toBe(true);
          expect(writes[index].durable).toBe(true);
          expect(asyncSyncs).toBe(index + 1);
          previous = current;
          trackPersistedContent(result);
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
        delay.disable();
        const outcomes = await Promise.all(progress.mock.results.map((result) => result.value));
        expect(outcomes).toEqual(calls.map(() => "appended"));
        const metrics = {
          historyBytes: initial.length,
          appends: writes.length,
          writtenBytes: writes.reduce((total, write) => total + write.payload.length, 0),
          newResultBytes: previous.length - initial.length,
          asyncSyncs,
          priorContentReads,
          rewrites: outcomes.filter((outcome) => outcome === "rewritten").length,
          syncFsyncs: syncFsync.mock.calls.length,
          syncWrites: syncWrite.mock.calls.length,
          syncFsyncMs,
          maxDelayMs: delay.max / 1e6,
          elapsedMs: performance.now() - started,
        };
        process.stderr.write("[result-order bench] " + JSON.stringify({ order: reversed ? "reverse" : "forward", ...metrics }) + "\n");
        syncFsync.mockRestore();
        syncWrite.mockRestore();
        open.mockRestore();
        progress.mockRestore();
        for (const restore of restoreContents) restore();
        const expected = calls.map((call) => call.id);
        const raw = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
        expect(raw.filter((row) => row.role === "tool_result").map((row) => row.toolUseId))
          .toEqual((reversed ? [...calls].reverse() : calls).map((call) => call.id));
        // Live readers see call order before final rewrite normalizes the file.
        expect((mm.sessions.loadSession(SESSION) as Array<{ role: string; toolUseId?: string }>).filter((row) => row.role === "tool_result").map((row) => row.toolUseId)).toEqual(expected);
        await mm.sessions.saveSession(SESSION, history.getMessages());
        const saved = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
        expect(saved.filter((row) => row.role === "tool_result").map((row) => row.toolUseId)).toEqual(expected);
        return metrics;
      } finally {
        delay.disable();
        syncFsync.mockRestore();
        syncWrite.mockRestore();
        open.mockRestore();
        progress.mockRestore();
        for (const restore of restoreContents) restore();
        await journal.end();
        await cleanupTmpDir(dir);
      }
    };
    const forward: Awaited<ReturnType<typeof measure>>[] = [];
    const reverse: Awaited<ReturnType<typeof measure>>[] = [];
    for (let trial = 0; trial < 3; trial++) {
      forward.push(await measure(false));
      reverse.push(await measure(true));
    }
    for (const sample of [...forward, ...reverse]) {
      expect(sample.rewrites).toBe(0);
      expect(sample.syncFsyncs).toBe(0);
      expect(sample.syncWrites).toBe(0);
      expect(sample.appends).toBe(6);
      expect(sample.asyncSyncs).toBe(6);
      expect(sample.writtenBytes).toBe(sample.newResultBytes);
      expect(sample.priorContentReads).toBe(0);
    }
    // Timing is diagnostic; gate actual byte work, async durability, and synchronous I/O counts.
  });
});
