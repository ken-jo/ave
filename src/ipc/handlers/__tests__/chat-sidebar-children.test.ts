import { mkdtempSync, readdirSync, renameSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { afterQueuedCallbacks, deferred } from "../../../__tests__/support/deferred.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { SubAgentRunner } from "../../../engine/subagent-runner.js";
import { SessionRepository } from "../../../memory/session-repository.js";
import { SESSION_LIST_MAX_LIMIT } from "../../../shared/session-lookup.js";
import type { IpcDeps } from "../../types.js";
import { handleChatSessionHistory, handleChatSessions } from "../chat.js";

const id = (i: number) => `aaaaaaaa-1111-4222-8333-${String(i).padStart(12, "0")}`;
const first = id(0);
const second = id(1);
let home: string;
let children: SessionRepository;
let deps: IpcDeps;

function childPath(i: number) {
  return join(home, "children", "sessions", id(i));
}

function metadata(i: number, originSessionId: string, extra = {}) {
  return JSON.stringify({ sessionKind: "subagent", originSessionId, spawnId: `spawn-${i}`, title: `child ${i}`, ...extra });
}

function child(i: number, origin: string, extra = {}) {
  const path = childPath(i);
  writeFileSync(`${path}.jsonl`, '{"role":"user","content":"question"}\n');
  writeFileSync(`${path}.meta.json`, metadata(i, origin, extra));
  utimesSync(`${path}.jsonl`, 1000 + i, 1000 + i);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "sidebar-children-"));
  const sessions = new SessionRepository({ aveDir: home });
  children = new SessionRepository({ aveDir: join(home, "children") });
  for (const parent of [first, second]) {
    const path = join(home, "sessions", parent);
    writeFileSync(`${path}.jsonl`, '{"role":"user","content":"parent"}\n');
    writeFileSync(`${path}.meta.json`, JSON.stringify({ sessionKind: "main", projectRoot: "/project", title: parent }));
  }
  const runner = new SubAgentRunner({ subAgentMemoryManager: { sessions: children } } as never);
  deps = {
    memoryManager: { sessions }, conversationLoop: { getSessionId: () => first }, getSubAgentRunner: () => runner,
    workBoardStore: { get: () => Promise.resolve({ status: "found", item: { title: "board" } }) },
  } as unknown as IpcDeps;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupTmpDir(home);
});

it("uses a single activity snapshot for a synchronous sidebar listing and refreshes it on the next query", async () => {
  const runner = deps.getSubAgentRunner?.();
  if (!runner) throw new Error("Missing sidebar runner");
  const snapshot = vi.spyOn(runner, "getSessionActivitySnapshot");
  const list = () => handleChatSessions(deps, {
    families: ["main", "subagent"], sidebar: { rootLimit: 10, expandedParentIds: [first], keptSessionIds: [first, second] },
  });
  await list();
  expect(snapshot).toHaveBeenCalledTimes(1);
  await list();
  expect(snapshot).toHaveBeenCalledTimes(2);
});

it("shares one metadata pass across families, pages, expansions, kept rows and parent hints", async () => {
  const project = { projectRoot: "/project" };
  for (let i = 2; i <= SESSION_LIST_MAX_LIMIT + 2; i++) child(i, first, project);
  child(200, second, project);
  child(201, first, { projectRoot: "/elsewhere" });
  child(202, "work-board:1", project);
  child(203, "work-board-briefing:daily", project);
  child(204, id(2), project);
  const read = vi.spyOn(children, "readSessionMetadataStrict");
  const query = {
    families: ["main", "subagent", "work-board"], limit: 1,
    before: new Date(1204_000).toISOString(), beforeId: id(204),
    sidebar: { rootLimit: 10, expandedParentIds: [first, second, first], keptSessionIds: [id(204)] },
  };
  const result = await handleChatSessions(deps, query);
  expect(result.sessions.map((row) => row.id)).toEqual([id(202)]);
  expect(result.related?.map((row) => row.id)).toEqual([
    first, ...Array.from({ length: SESSION_LIST_MAX_LIMIT }, (_, i) => id(SESSION_LIST_MAX_LIMIT + 2 - i)),
    second, id(200), id(204), id(2),
  ]);
  expect(result.sidebar?.rows.filter((row) => row.hasChildren).map((row) => row.id)).toEqual([first, second, id(2)]);
  expect(read).toHaveBeenCalledTimes(SESSION_LIST_MAX_LIMIT + 6);
  unlinkSync(`${childPath(200)}.jsonl`);
  const next = await handleChatSessions(deps, query);
  expect(next.sidebar?.rows.find((row) => row.id === second)?.hasChildren).toBe(false);
  expect(next.related?.some((row) => row.id === id(200))).toBe(false);
});

const restored = (parent: string) => handleChatSessionHistory(deps, parent).restoredSubAgents;

it("omits a child deleted while the board lookup is pending and clears its parent hint", async () => {
  child(3, first, { projectRoot: "/project" });
  child(4, "work-board:1");
  const item = deferred<{ status: "found"; item: { title: string } }>();
  const get = vi.fn(() => item.promise);
  const pending = handleChatSessions({ ...deps, workBoardStore: { get } } as unknown as IpcDeps, {
    families: ["main", "subagent", "work-board"], limit: 10, sidebar: { rootLimit: 10, expandedParentIds: [first] },
  });
  await vi.waitFor(() => expect(get).toHaveBeenCalledWith(1));
  unlinkSync(`${childPath(3)}.jsonl`);
  item.resolve({ status: "found", item: { title: "Item" } });
  const { sessions, related, sidebar } = await pending;
  expect({
    stale: [...sessions, ...(related ?? []), ...(sidebar?.rows ?? [])].some((row) => row.id === id(3)),
    hasChildren: sidebar?.rows.find((row) => row.id === first)?.hasChildren,
  }).toEqual({ stale: false, hasChildren: false });
});

it("drops a later kept child and its parent hint when deleted during a kept board title lookup", async () => {
  child(3, first, { projectRoot: "/project" });
  child(4, "work-board:1");
  const item = deferred<{ status: "found"; item: { title: string } }>();
  const get = vi.fn(() => item.promise);
  const pending = handleChatSessions({ ...deps, workBoardStore: { get } } as unknown as IpcDeps, {
    families: ["main", "subagent", "work-board"], after: new Date(2000_000).toISOString(),
    sidebar: { rootLimit: 10, expandedParentIds: [], keptSessionIds: [id(4), id(3)] },
  });
  await afterQueuedCallbacks();
  await vi.waitFor(() => expect(get).toHaveBeenCalledWith(1));
  unlinkSync(`${childPath(3)}.jsonl`);
  item.resolve({ status: "found", item: { title: "Item" } });
  const { related, sidebar } = await pending;
  expect({
    kept: related?.map((row) => row.id),
    stale: sidebar?.rows.some((row) => row.id === id(3)),
    hasChildren: sidebar?.rows.find((row) => row.id === first)?.hasChildren,
  }).toEqual({ kept: [id(4)], stale: false, hasChildren: false });
});

it.skipIf(process.platform === "win32")("uses only sidecars for main-only parent hints when a child transcript cannot open", async () => {
  child(3, first, { projectRoot: "/project" });
  child(4, second, { projectRoot: "/elsewhere" });
  child(5, second);
  const path = `${childPath(3)}.jsonl`;
  unlinkSync(path);
  symlinkSync(path, path);
  const { sidebar } = await handleChatSessions(deps, {
    families: ["main"], sidebar: { rootLimit: 10, expandedParentIds: [] },
  });
  expect(sidebar?.rows.filter((row) => row.hasChildren).map((row) => row.id)).toEqual([first]);
});

it("includes a later child reparented during an earlier warm metadata read", () => {
  child(3, first);
  child(4, second);
  const files = readdirSync(join(home, "children", "sessions")).filter((file) => file.endsWith(".jsonl"));
  const [earlier, later] = files[0] === `${id(3)}.jsonl` ? [3, 4] : [4, 3];
  const parent = earlier === 3 ? first : second;
  const ids = () => restored(parent)?.map((row) => row.childSessionId);
  expect(ids()).toEqual([id(earlier)]);
  const load = children.readSessionMetadataStrict.bind(children);
  vi.spyOn(children, "readSessionMetadataStrict").mockImplementationOnce((key) => {
    expect(key).toBe(id(earlier));
    const path = `${childPath(later)}.meta.json`;
    writeFileSync(`${path}.new`, metadata(later, parent));
    renameSync(`${path}.new`, path);
    return load(key);
  });
  expect(ids()).toEqual([id(4), id(3)]);
  expect(ids()).toEqual([id(4), id(3)]);
});

it.skipIf(process.platform === "win32")("restores healthy children despite a symlink loop on an unrelated sidecar", () => {
  child(3, first);
  child(4, second);
  const path = `${childPath(4)}.meta.json`;
  unlinkSync(path);
  symlinkSync(path, path);
  expect(children.listSubAgentSessionsForOrigin(first).map((row) => row.childSessionId)).toEqual([id(3)]);
  unlinkSync(path);
  writeFileSync(path, metadata(4, first));
  expect(restored(first)?.map((row) => row.childSessionId)).toEqual([id(4), id(3)]);
  unlinkSync(path);
  symlinkSync(path, path);
  expect(restored(second)).toEqual([]);
});

it("surfaces a metadata reader contract failure during checkpoint recovery", () => {
  child(3, first);
  writeFileSync(`${childPath(3)}.jsonl`, "");
  const failure = new TypeError("unexpected metadata reader failure");
  vi.spyOn(children, "readSessionMetadataStrict").mockImplementationOnce(() => { throw failure; });
  expect(() => children.loadSession(id(3))).toThrow(failure);
});

it("reads child metadata once for empty transcripts with and without checkpoint recovery", async () => {
  child(3, first);
  child(4, first, { checkpoints: [{
    id: "checkpoint", triggeredAt: "2026-01-01T00:00:00Z", trigger: "auto-compact",
    ctxUsageAtTrigger: 0.9, summary: null, messageCountAtTrigger: 1, compactNum: 1,
  }] });
  for (const i of [3, 4]) writeFileSync(`${childPath(i)}.jsonl`, "");
  await children.saveCheckpointSnapshot(id(4), 1, [{ role: "user", content: "Recovered" }]);
  const read = vi.spyOn(children, "readSessionMetadataStrict");
  const result = await handleChatSessions(deps, { families: ["subagent"], limit: 10, sidebar: { rootLimit: 10, expandedParentIds: [] } });
  expect(result.sessions.find((row) => row.id === id(4))?.preview).toBe("Recovered");
  expect(read.mock.calls.map(([key]) => key).sort()).toEqual([id(3), id(4)]);
});

it("rechecks matches only on a warm switch, keeping spawn fields and transcript order live", () => {
  child(2, first, { subAgentTitle: "specific", originToolUseId: "tool" });
  child(3, first);
  child(4, second);
  child(5, second, { spawnId: undefined });
  child(6, first, { sessionKind: "main" });
  expect(restored(second)?.map((row) => row.childSessionId)).toEqual([id(4)]);
  utimesSync(`${childPath(2)}.jsonl`, 2000, 2000);
  const read = vi.spyOn(children, "readSessionMetadataStrict");
  expect(restored(first)).toEqual([
    { childSessionId: id(2), spawnId: "spawn-2", title: "specific", toolUseId: "tool", modifiedAt: new Date(2000_000).toISOString() },
    { childSessionId: id(3), spawnId: "spawn-3", title: "child 3", modifiedAt: new Date(1003_000).toISOString() },
  ]);
  expect(read.mock.calls.map(([key]) => key).sort()).toEqual([id(2), id(3)]);
});

it("discovers same-size reparenting with restored mtime, replacements, local writes, deletions and recreation", async () => {
  child(2, first);
  child(3, second);
  const ids = (parent: string) => restored(parent)?.map((row) => row.childSessionId);
  expect(ids(second)).toEqual([id(3)]);
  const path = `${childPath(2)}.meta.json`;
  const { mtime } = statSync(path);
  writeFileSync(path, metadata(2, second));
  utimesSync(path, mtime, mtime);
  expect(ids(second)).toEqual([id(3), id(2)]);
  expect(ids(first)).toEqual([]);
  writeFileSync(`${path}.tmp`, metadata(2, first));
  renameSync(`${path}.tmp`, path);
  expect(ids(first)).toEqual([id(2)]);
  await children.saveSessionMetadata(id(2), { sessionKind: "subagent", spawnId: "updated", originSessionId: second });
  expect(restored(second)?.find((row) => row.childSessionId === id(2))?.spawnId).toBe("updated");
  unlinkSync(path);
  unlinkSync(`${childPath(3)}.jsonl`);
  expect(ids(second)).toEqual([]);
  child(3, first);
  child(4, second);
  expect(ids(first)).toEqual([id(3)]);
  expect(ids(second)).toEqual([id(4)]);
});

it("retries a replacement during metadata loading and a failed read without caching either as an exclusion", () => {
  child(2, first);
  const load = children.readSessionMetadataStrict.bind(children);
  const read = vi.spyOn(children, "readSessionMetadataStrict").mockImplementationOnce((key) => {
    const previous = load(key);
    const path = `${childPath(2)}.meta.json`;
    writeFileSync(`${path}.new`, metadata(2, second));
    renameSync(`${path}.new`, path);
    return previous;
  });
  restored(first);
  expect(restored(second)?.map((row) => row.childSessionId)).toEqual([id(2)]);
  read.mockReturnValueOnce({ failure: "missing" });
  expect(restored(second)).toEqual([]);
  expect(restored(second)?.map((row) => row.childSessionId)).toEqual([id(2)]);
});

it("propagates an unexpected repository failure without losing the next lookup", () => {
  child(2, first);
  vi.spyOn(children, "readSessionMetadataStrict").mockImplementationOnce(() => { throw new Error("unexpected read failure"); });
  expect(() => restored(first)).toThrow("unexpected read failure");
  expect(restored(first)?.map((row) => row.childSessionId)).toEqual([id(2)]);
});
