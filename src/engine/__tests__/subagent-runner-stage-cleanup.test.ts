import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const shell = vi.hoisted(() => ({ fail: new Set<string>(), ended: [] as string[] }));
vi.mock("../../tools/shell-tools.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../tools/shell-tools.js")>();
  return {
    ...actual,
    endShellSession: vi.fn(async (sessionId: string) => {
      shell.ended.push(sessionId);
      if (shell.fail.has(sessionId)) throw new Error("shell cleanup failed");
      return undefined;
    }),
  };
});

import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { A2ATaskState } from "../../shared/a2a.js";
import { ToolRegistry } from "../../tools/registry.js";
import { SubAgentRunner, type SubAgentSpawnResult } from "../subagent-runner.js";
import { makeSubagentLoopDeps as buildLoopDeps } from "./support/subagent-loop-fixtures.js";

// A task's stage sessions (origin work-board:<id>) are deleted once the board no longer holds the task and no live run owns
// them: on the user's delete, when a run settles, and at boot. "Gone" is read from the board each time.

const dirs: string[] = [];
const memories: MemoryManager[] = [];
afterEach(async () => {
  shell.fail.clear();
  shell.ended.length = 0;
  for (const memory of memories.splice(0)) memory.sessions.closeSearchIndex();
  for (const dir of dirs.splice(0)) await cleanupTmpDir(dir);
});

type Internals = {
  trackRun: (args: { childSessionId: string; originSessionId?: string; title: string; initialTaskState?: string; abort?: () => void }) => unknown;
  finalizeRun: (run: unknown, result: SubAgentSpawnResult) => void;
};

function stageId(): string {
  return `sub-7b46aba6-${randomUUID()}`;
}

function setup(dir = mkdtempSync(join(tmpdir(), "ave-stage-cleanup-"))) {
  if (!dirs.includes(dir)) dirs.push(dir);
  const board = new Set<number>();
  // One read of the board: the ids it holds. `unreadable` makes the read throw, as heldItemIds does for a board it cannot read.
  const probe = { reads: 0, unreadable: false };
  const memory = new MemoryManager({ aveDir: dir });
  memories.push(memory);
  const registry = new ToolRegistry();
  const runner = new SubAgentRunner({
    parentDeps: buildLoopDeps(registry), toolRegistry: registry, subAgentMemoryManager: memory,
    workBoardItemIds: async () => {
      probe.reads += 1;
      if (probe.unreadable) throw new Error("Work board file cannot be read");
      return new Set(board);
    },
  });
  const internals = runner as unknown as Internals;
  const session = async (originSessionId: string, id = stageId()) => {
    await memory.sessions.saveSession(id, [{ role: "user", content: `child of ${originSessionId}` }] as never);
    await memory.sessions.saveSessionMetadata(id, { sessionKind: "subagent", originSessionId } as never);
    return id;
  };
  const stage = (itemId: number, id = stageId()) => session(`work-board:${itemId}`, id);
  const present = (id: string) => memory.sessions.hasSessionTranscript(id);
  const result = (childSessionId: string, extra: Partial<SubAgentSpawnResult> = {}): SubAgentSpawnResult => ({
    summary: "end", toolCallCount: 0, turnCount: 0, childSessionId, entries: [], ok: true, ...extra,
  });
  return { dir, board, probe, memory, runner, internals, session, stage, present, result };
}

describe("work-board stage cleanup", () => {
  it("deletes only the deleted task's own stages: a neighbouring id and a conversation's child stay", async () => {
    const h = setup();
    const plan = await h.stage(4);
    const execute = await h.stage(4);
    const neighbour = await h.stage(40);
    h.board.add(40);
    const child = await h.session("aaaaaaaa-1111-4111-8111-111111111111");
    expect((await h.runner.deleteWorkBoardItemSessions(4)).sort()).toEqual([plan, execute].sort());
    expect([plan, execute, neighbour, child].map(h.present)).toEqual([false, false, true, true]);
    expect([plan, execute].map((id) => h.memory.sessions.wasSessionDeleted(id))).toEqual([true, true]);
  });

  it("keeps every stage while the board cannot be read: on delete, at run end and in the boot sweep", async () => {
    const h = setup();
    const settled = await h.stage(4);
    const running = await h.stage(4);
    h.probe.unreadable = true;
    expect(await h.runner.deleteWorkBoardItemSessions(4)).toEqual([]);
    const run = h.internals.trackRun({ childSessionId: running, originSessionId: "work-board:4", title: "execute", initialTaskState: A2ATaskState.WORKING, abort: () => {} });
    h.internals.finalizeRun(run, h.result(running));
    await vi.waitFor(() => expect(h.probe.reads).toBe(2));
    expect(await h.runner.sweepDeletedWorkBoardStages()).toEqual([]);
    expect(h.probe.reads).toBe(3);
    expect([settled, running].map(h.present)).toEqual([true, true]);
    expect(shell.ended).toEqual([]);
  });

  it("reads the board once for a boot sweep over many tasks", async () => {
    const h = setup();
    h.board.add(2);
    const orphans = [await h.stage(1), await h.stage(3), await h.stage(5)];
    const kept = await h.stage(2);
    expect((await h.runner.sweepDeletedWorkBoardStages()).sort()).toEqual([...orphans].sort());
    expect(h.probe.reads).toBe(1);
    expect(h.present(kept)).toBe(true);
  });

  it("keeps a stage whose interrupted run is still unwinding, and deletes it when that run settles", async () => {
    const h = setup();
    h.board.add(4);
    const id = await h.stage(4);
    const abort = vi.fn();
    const run = h.internals.trackRun({ childSessionId: id, originSessionId: "work-board:4", title: "execute", initialTaskState: A2ATaskState.WORKING, abort });
    expect(h.runner.interruptRun(id, "work-board:4").ok).toBe(true);
    expect(abort).toHaveBeenCalledOnce();
    h.board.delete(4);
    expect(await h.runner.deleteWorkBoardItemSessions(4)).toEqual([]);
    expect(h.present(id)).toBe(true);
    h.internals.finalizeRun(run, h.result(id, { ok: false, stopReason: "interrupted", error: "interrupted" }));
    await vi.waitFor(() => expect(h.present(id)).toBe(false));
    expect(shell.ended).toEqual([id]);
  });

  it("deletes a deleted task's stage that ended waiting for input, which no process will resume", async () => {
    const h = setup();
    h.board.add(4);
    const suspended = await h.stage(4);
    const roundCap = await h.stage(4);
    for (const [id, extra] of [[suspended, { incomplete: true }], [roundCap, { stopReason: "round-cap" }]] as const) {
      const run = h.internals.trackRun({ childSessionId: id, originSessionId: "work-board:4", title: "plan", initialTaskState: A2ATaskState.WORKING, abort: () => {} });
      h.internals.finalizeRun(run, h.result(id, extra));
      expect(h.runner.getSessionActivity(id)?.attention).toBe(true);
    }
    // While the task exists, its waiting stages are kept.
    await new Promise((resolve) => setImmediate(resolve));
    expect([h.present(suspended), h.present(roundCap)]).toEqual([true, true]);
    h.board.delete(4);
    expect((await h.runner.deleteWorkBoardItemSessions(4)).sort()).toEqual([suspended, roundCap].sort());
  });

  it("keeps a stage waiting on a live approval card until its run ends", async () => {
    const h = setup();
    const id = await h.stage(4);
    // The run is inside its turn (not finalized): an approval wait is live whatever its status reads.
    h.internals.trackRun({ childSessionId: id, originSessionId: "work-board:4", title: "plan", initialTaskState: A2ATaskState.INPUT_REQUIRED, abort: () => {} });
    expect(await h.runner.deleteWorkBoardItemSessions(4)).toEqual([]);
    expect(h.present(id)).toBe(true);
  });

  it("sweeps at boot the stages of tasks the board no longer holds, keeping present tasks and live runs", async () => {
    const first = setup();
    first.board.add(8);
    const orphan = await first.stage(7);
    const kept = await first.stage(8);
    const live = await first.stage(9);
    const neighbour = await first.stage(70);
    first.board.add(70);
    first.memory.sessions.closeSearchIndex();
    memories.splice(memories.indexOf(first.memory), 1);

    // A restart: a new runner on the same store; the board holds 8 and 70; a run of task 9 is live in this process.
    const restarted = setup(first.dir);
    restarted.board.add(8);
    restarted.board.add(70);
    restarted.internals.trackRun({ childSessionId: live, originSessionId: "work-board:9", title: "live", initialTaskState: A2ATaskState.WORKING, abort: () => {} });
    expect(await restarted.runner.sweepDeletedWorkBoardStages()).toEqual([orphan]);
    expect([orphan, kept, live, neighbour].map(restarted.present)).toEqual([false, true, true, true]);
  });

  it("keeps the stage of a new task that reuses a deleted task's id when its run ends", async () => {
    const h = setup();
    h.board.add(4);
    const old = await h.stage(4);
    h.board.delete(4);
    expect(await h.runner.deleteWorkBoardItemSessions(4)).toEqual([old]);
    // The board file is replaced with a lower nextId, and a new task 4 runs.
    h.board.add(4);
    const reused = await h.stage(4);
    const run = h.internals.trackRun({ childSessionId: reused, originSessionId: "work-board:4", title: "new", initialTaskState: A2ATaskState.WORKING, abort: () => {} });
    h.internals.finalizeRun(run, h.result(reused));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(shell.ended).toEqual([old]);
    expect(h.present(reused)).toBe(true);
  });

  it("keeps a stage whose shell cleanup fails, and deletes it on the next sweep once cleanup succeeds", async () => {
    const h = setup();
    const id = await h.stage(5);
    shell.fail.add(id);
    expect(await h.runner.deleteWorkBoardItemSessions(5)).toEqual([]);
    expect(h.present(id)).toBe(true);
    shell.fail.delete(id);
    expect(await h.runner.sweepDeletedWorkBoardStages()).toEqual([id]);
    expect(h.present(id)).toBe(false);
    expect(shell.ended).toEqual([id, id]);
  });
});
