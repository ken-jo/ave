import { mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { StarredStore } from "../../data/starred-store.js";
import { handleChatGetHistory, handleChatSessionHistory } from "../../ipc/handlers/chat.js";
import * as atomic from "../../lib/atomic-file.js";
import { SessionRepository } from "../session-repository.js";
import { WindowsSessionRepository } from "../session-repository-win32.js";
import { SessionSearchIndex } from "../session-search-index.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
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
    expect(writer).toHaveBeenCalledWith(path, expect.any(String));
    expect(statSync(`${path}.lock`).isDirectory()).toBe(true);
  } finally {
    release.resolve();
    await Promise.all([first, second]);
  }
  expect(sessions.loadSession(ID)).toEqual([]);
});

it.each([["ordinary", SessionRepository], ["policy-aware", WindowsSessionRepository]] as const)("reuses the search handle and avoids reloading unchanged content for a rename in %s", async (_kind, Repository) => {
  sessions = new Repository({ aveDir: dir });
  const close = vi.spyOn(SessionSearchIndex.prototype, "close");
  await sessions.saveSession(ID, ROWS);
  const read = vi.spyOn(sessions, "loadSession");
  await sessions.updateSessionRowFields(ID, { title: "Renamed" });
  expect(sessions.searchSessions("searchable")).toHaveLength(1);
  expect.soft(read).not.toHaveBeenCalled();
  expect.soft(close).not.toHaveBeenCalled();
  sessions.closeSearchIndex();
  expect(close).toHaveBeenCalledOnce();
  expect(sessions.getSessionListEntry(ID)?.title).toBe("Renamed");
});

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

it("replaces the starred file atomically", () => {
  const filePath = join(dir, "starred.json");
  const store = new StarredStore({ filePath });
  const write = vi.spyOn(atomic, "writeUtf8FileAtomicSync");
  store.add({ sessionId: ID, messageIndex: 0, role: "user", text: "saved" });
  expect(write).toHaveBeenCalledWith(filePath, expect.any(String));
  expect(new StarredStore({ filePath }).list()).toEqual(store.list());
});

it("extends cached ownership when progress appends a tool result", async () => {
  await sessions.saveSession(ID, []);
  const capture = sessions.startToolOutputCapture(ID, "progress");
  capture.append(Buffer.from("log"));
  const outputArtifact = await capture.finish();
  const result = { role: "tool_result", toolUseId: "progress", content: "log", meta: { outputArtifact, messageId: "row" } };
  expect(await sessions.appendSessionProgress(ID, [result])).toBe("appended");
  vi.mocked(readFileSync).mockClear();
  const next = sessions.startToolOutputCapture(ID, "later");
  await next.finish();
  next.abandon?.();
  expect(vi.mocked(readFileSync).mock.calls.map(([name]) => name)).not.toContain(join(dir, "sessions", `${ID}.jsonl`));
  expect(sessions.loadToolOutputArtifact(ID, "progress", outputArtifact)).toBe("log");
});
