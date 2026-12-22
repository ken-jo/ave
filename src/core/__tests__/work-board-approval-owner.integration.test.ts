import { testSurface } from "../../__tests__/support/approval-surface.js";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { WebContents } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { arrivalBeforeCompletion } from "../../__tests__/support/arrival-before-completion.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { SubAgentRunner } from "../../engine/subagent-runner.js";
import type { LLMProvider, StreamEvent } from "../../engine/llm/types.js";
import { makeSubagentLoopDeps, patchLoopProvider } from "../../engine/__tests__/support/subagent-loop-fixtures.js";
import { HookRunner } from "../../hooks/hook-runner.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { WorkBoardStore } from "../../main/work-board-store.js";
import { ApprovalGate, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { approvalSurfaceRegistry } from "../../permissions/approval-surface-registry.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { workBoardOriginSessionId } from "../../shared/work-board-types.js";
import { decideStoredPlan } from "../../work-board/__tests__/board-test-fixtures.js";
import { createDynamicTool } from "../../tools/base.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createWorkBoardEngine } from "../work-board-engine.js";

const childSessions = vi.hoisted(() => ({ prefix: "" }));

// Keep session writes and atomic renames real. Repository tests cover the physical
// flushes of child transcripts and metadata, and this suite exercises approval ownership.
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const sessionFds = new Set<number>();
  const openSync: typeof fs.openSync = (path, ...args) => {
    const fd = fs.openSync(path, ...args);
    if (typeof path === "string" && childSessions.prefix && path.startsWith(childSessions.prefix)) {
      sessionFds.add(fd);
    }
    return fd;
  };
  const closeSync: typeof fs.closeSync = (fd) => {
    sessionFds.delete(fd);
    fs.closeSync(fd);
  };
  const fsyncSync: typeof fs.fsyncSync = (fd) => {
    if (!sessionFds.has(fd)) fs.fsyncSync(fd);
  };
  return { ...fs, openSync, closeSync, fsyncSync };
});

withSourceHostResources();

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  childSessions.prefix = "";
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function surface(id: number) {
  const cards: ApprovalRequest[] = [];
  const firstCard = deferred<ApprovalRequest>();
  const contents = {
    id, isDestroyed: () => false,
    send: (channel: string, request: ApprovalRequest) => {
      if (channel === "ave:approval:request") {
        cards.push(request);
        firstCard.resolve(request);
      }
    },
  } as unknown as WebContents;
  return { contents, cards, firstCard: firstCard.promise };
}

async function boardRun() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-board-owner-")));
  const workspace = join(root, "workspace");
  const subagentHome = join(root, "subagent");
  childSessions.prefix = join(subagentHome, "sessions") + sep;
  mkdirSync(workspace);
  vi.stubEnv("AVE_HOME", join(root, "state"));
  cleanup.push(() => cleanupTmpDir(root));
  const capture = collectPermissionEvents();
  const events = capture.events;
  cleanup.push(async () => capture.restore());
  const gate = new ApprovalGate(approvalSurfaceRegistry.resolve, undefined, undefined);
  const operations: Promise<unknown>[] = [];
  let closing = false;
  function track<T>(start: () => Promise<T>): Promise<T> {
    if (closing) throw new Error("Board fixture is closing");
    const operation = start();
    operations.push(operation);
    void operation.catch(() => undefined);
    return operation;
  }
  const owner = surface(101);
  const foreign = surface(202);
  const registry = new ToolRegistry();
  registry.register(createDynamicTool({
    name: "board_read", description: "Read the work item", source: "builtin", category: "read",
    jsonSchema: { type: "object", properties: {} },
    execute: async () => ({ output: "work item", isError: false }),
  }));
  const path = join(workspace, "delivered.txt");
  const execute = vi.fn(async () => {
    await writeFile(path, "approved board execution");
    return { output: "wrote the work item", isError: false };
  });
  registry.register(createDynamicTool({
    name: "board_write", description: "Write the work item", source: "builtin", category: "write",
    pathFields: ["path"], jsonSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    execute,
  }));
  const manager = new PermissionManager(join(root, "permissions.json"));
  manager.setMode("strict");
  const memory = new MemoryManager({ aveDir: subagentHome });
  memory.load();
  cleanup.push(async () => { memory.sessions.closeSearchIndex(); });
  cleanup.push(async () => {
    closing = true;
    gate.disposeAll();
    await Promise.allSettled(operations);
  });
  const scripts: StreamEvent[][] = [
    [{ type: "text_delta", text: "Write the approved work item once." }, { type: "message_complete", stopReason: "end_turn" }],
    [{ type: "tool_call", id: "board-write", name: "board_write", input: { path } }, { type: "message_complete", stopReason: "tool_use" }],
    [{ type: "text_delta", text: "Completed the approved work item." }, { type: "message_complete", stopReason: "end_turn" }],
  ];
  const provider: LLMProvider = {
    vendor: "openai",
    async *streamTurn() {
      const events = scripts.shift();
      if (!events) throw new Error("Unexpected model turn");
      yield* events;
    },
  };
  patchLoopProvider(provider);
  const runner = new SubAgentRunner({
    parentDeps: makeSubagentLoopDeps(registry, {
      permissionManager: manager, approvalGate: gate, approvalSurface: "interactive", hookRunner: new HookRunner(), getAdditionalDirectories: () => [workspace], getDefaultProject: () => ({ projectRoot: workspace }),
      authorizeProject: (projectRoot) => projectRoot === workspace ? { projectRoot } : null,
    }),
    toolRegistry: registry, subAgentMemoryManager: memory,
  });
  const store = new WorkBoardStore(join(root, "board.json"));
  const created = await track(() => store.create({ title: "Deliver the work item", projectRoot: workspace }));
  if (created.status !== "created") throw new Error("Unable to create board item");
  const engine = createWorkBoardEngine({ store, getRunner: () => runner, emitProgress: () => undefined });
  const approve = (request: ApprovalRequest, contents: WebContents) => gate.resolveFromDesktopRenderer(request.id, {
    requestId: request.id, choice: "allow-once", nonce: request.nonce, hmac: request.hmac,
  }, testSurface(contents));
  const runItem = (approvalSurface?: WebContents) => track(() => engine.runItem(created.itemId, { approvalSurface: approvalSurface && testSurface(approvalSurface) }));
  const decide = (surface?: WebContents) => track(() => decideStoredPlan(engine, store, created.itemId, "approve", { surface }));
  return { owner, foreign, execute, gate, engine, store, itemId: created.itemId, events, approve, path, runItem, decide, track };
}

// The plan approval is a work approval stored on the item (permission-decision-tree.md "Work approvals"), so it sends no card. The execute
// child it authorizes enters CHILD → H: its tool calls are cards on the window that made the decision, judged by the current mode.
describe("Work Board registered approval owner", () => {
  it("sends no card for the plan, then delivers the execute child's tool card to the deciding window through the real gate", async () => {
    const f = await boardRun();
    expect((await f.runItem(f.owner.contents)).status).toBe("awaiting_approval");
    expect(f.owner.cards).toHaveLength(0);
    expect(f.foreign.cards).toHaveLength(0);
    expect(approvalSurfaceRegistry.resolve(workBoardOriginSessionId(f.itemId))).toBeNull();

    const running = f.decide(f.owner.contents);
    const action = await arrivalBeforeCompletion(f.owner.firstCard, running);
    expect(f.owner.cards).toHaveLength(1);
    // Default mode: the execute child's write is an ordinary ask, exactly as before the plan approval moved off the gate.
    expect(action.toolName).toBe("board_write");
    expect(action.sessionId).not.toBe(workBoardOriginSessionId(f.itemId));
    expect(approvalSurfaceRegistry.resolve(action.sessionId)).toBe(testSurface(f.owner.contents));
    expect(f.foreign.cards).toHaveLength(0);
    expect(f.gate.listPendingRendererRequests(testSurface(f.foreign.contents))).toEqual([]);
    expect(f.approve(action, f.foreign.contents)).toBeNull();
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.approve(action, f.owner.contents)?.choice).toBe("allow-once");
    expect((await running).status).toBe("completed");
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(await readFile(f.path, "utf8")).toBe("approved board execution");
    expect(f.approve(action, f.owner.contents)).toBeNull();
    expect(f.execute).toHaveBeenCalledTimes(1);
    // The foreign window's answer to the execute child's card is refused and audited; the plan itself sent no card to refuse.
    expect(f.events.filter(({ event, reasonCode }) => event === "approval_response_rejected" && reasonCode === "surface-owner-required")).toHaveLength(1);
    expect(approvalSurfaceRegistry.resolve(workBoardOriginSessionId(f.itemId))).toBeNull();
  });

  it("cannot transfer a live board run through a second run request or a second decision", async () => {
    const f = await boardRun();
    expect((await f.runItem(f.owner.contents)).status).toBe("awaiting_approval");
    const stored = await f.track(() => f.store.get(f.itemId));
    if (stored.status !== "found" || !stored.item.planApproval || !stored.item.runId) throw new Error("missing plan");
    const runId = stored.item.runId;
    const planHash = stored.item.planApproval.planHash;
    const running = f.decide(f.owner.contents);
    const action = await arrivalBeforeCompletion(f.owner.firstCard, running);
    expect((await f.runItem(f.foreign.contents)).status).toBe("already_running");
    const again = await f.track(() => f.engine.decidePlan(
      f.itemId,
      { runId, planHash, decision: "approve" },
      { approvalSurface: testSurface(f.foreign.contents) },
    ));
    expect(again.result).toEqual({ ok: false, reason: "already_running" });
    expect(approvalSurfaceRegistry.resolve(workBoardOriginSessionId(f.itemId))).toBe(testSurface(f.owner.contents));
    expect(f.gate.listPendingRendererRequests(testSurface(f.foreign.contents))).toEqual([]);
    f.gate.resolveFromDesktopRenderer(action.id, { requestId: action.id, choice: "deny-once", nonce: action.nonce, hmac: action.hmac }, testSurface(f.owner.contents));
    await running;
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("keeps a background plan waiting, and an approval without a window denies the execute child's tool call", async () => {
    const f = await boardRun();
    // No surface is not a reason to deny the plan: the decision is stored and waits for the user.
    expect((await f.runItem()).status).toBe("awaiting_approval");
    await f.decide();
    expect(f.owner.cards).toHaveLength(0);
    expect(f.foreign.cards).toHaveLength(0);
    // Headless means deny still holds for every tool call the child makes.
    expect(f.execute).not.toHaveBeenCalled();
  });
});
