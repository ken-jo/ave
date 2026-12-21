import { mkdtempSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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

it("shares one metadata pass across families, pages, expansions, kept rows and parent hints", async () => {
  const project = { projectRoot: "/project" };
  for (let i = 2; i <= SESSION_LIST_MAX_LIMIT + 2; i++) child(i, first, project);
  child(200, second, project);
  child(201, first, { projectRoot: "/elsewhere" });
  child(202, "work-board:1", project);
  child(203, "work-board-briefing:daily", project);
  child(204, id(2), project);
  const read = vi.spyOn(children, "loadSessionMetadata");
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

it("rechecks matches only on a warm switch, keeping spawn fields and transcript order live", () => {
  child(2, first, { subAgentTitle: "specific", originToolUseId: "tool" });
  child(3, first);
  child(4, second);
  child(5, second, { spawnId: undefined });
  child(6, first, { sessionKind: "main" });
  expect(restored(second)?.map((row) => row.childSessionId)).toEqual([id(4)]);
  utimesSync(`${childPath(2)}.jsonl`, 2000, 2000);
  const read = vi.spyOn(children, "loadSessionMetadata");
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
  const load = children.loadSessionMetadata.bind(children);
  const read = vi.spyOn(children, "loadSessionMetadata").mockImplementationOnce((key) => {
    const previous = load(key);
    const path = `${childPath(2)}.meta.json`;
    writeFileSync(`${path}.new`, metadata(2, second));
    renameSync(`${path}.new`, path);
    return previous;
  });
  restored(first);
  expect(restored(second)?.map((row) => row.childSessionId)).toEqual([id(2)]);
  read.mockReturnValueOnce(null);
  expect(restored(second)).toEqual([]);
  expect(restored(second)?.map((row) => row.childSessionId)).toEqual([id(2)]);
});

it("propagates an unexpected repository failure without losing the next lookup", () => {
  child(2, first);
  vi.spyOn(children, "loadSessionMetadata").mockImplementationOnce(() => { throw new Error("unexpected read failure"); });
  expect(() => restored(first)).toThrow("unexpected read failure");
  expect(restored(first)?.map((row) => row.childSessionId)).toEqual([id(2)]);
});
