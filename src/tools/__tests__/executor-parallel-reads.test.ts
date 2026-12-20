// Perf item 4: independent read-only calls from one model turn run concurrently, while every
// decision (hooks, rules, reviewer, cards) is still taken one at a time in tool_use order.
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { createDynamicTool, type Tool } from "../base.js";
import { ReadFileTool } from "../file-tools.js";
import { createWebFetchTool } from "../web-fetch.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { ApprovalGate, IPC_APPROVAL_REQUEST, type ApprovalChoice, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { makeMockWebContents } from "../../__tests__/test-helpers.js";
import { wireJudgeForTest } from "../../__tests__/support/reviewer-judge.js";
import {
  __resetSessionStoreForTest,
  approvalCacheKeyIdentity,
  canonicalStringify,
  recordApproval,
} from "../../permissions/user-approval-store.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { userPermissionContext } from "./tool-context-fixture.js";
import type { ToolResult } from "../executor.js";

const roots: string[] = [];
afterEach(async () => {
  __resetSessionStoreForTest();
  for (const root of roots.splice(0)) await cleanupTmpDir(root);
});

function workspace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-parallel-reads-")));
  roots.push(root);
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  for (let i = 0; i < 8; i += 1) writeFileSync(join(project, `file-${i}.txt`), `content ${i}\n`);
  writeFileSync(join(project, ".env"), "TOKEN=fixture\n");
  mkdirSync(join(project, "nested"), { recursive: true });
  writeFileSync(join(project, "nested", ".env"), "TOKEN=nested\n");
  return { root, project, manager: (mode: "strict" | "auto" | "allow" = "strict") => {
    const manager = new PermissionManager(join(root, `permissions-${Math.random()}.json`));
    manager.setMode(mode);
    return manager;
  } };
}

interface HandlerEvent { kind: "start" | "end"; id: string; at: number }

/** The stock read_file definition with only its handler wrapped, so the executor judges the real tool. */
function instrumentedRead(events: HandlerEvent[], delayMs: number): Tool {
  const tool = new ReadFileTool();
  const execute = tool.execute.bind(tool);
  Object.defineProperty(tool, "execute", {
    value: async (input: { path: string }, ctx: Parameters<typeof execute>[1]) => {
      events.push({ kind: "start", id: input.path, at: Date.now() });
      try {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return await execute(input, ctx);
      } finally {
        events.push({ kind: "end", id: input.path, at: Date.now() });
      }
    },
  });
  return tool;
}

function peakInFlight(events: HandlerEvent[]): number {
  let current = 0;
  let peak = 0;
  for (const event of events) {
    current += event.kind === "start" ? 1 : -1;
    peak = Math.max(peak, current);
  }
  return peak;
}

/** Answers each card after a delay. "allow-session" records the session approval from the gate snapshot, as the
 * desktop record handler does, and then resolves the card. */
function answeringGate(choice: ApprovalChoice, answerAfterMs: number) {
  const wc = makeMockWebContents();
  const gate = new ApprovalGate(wc as never);
  const cards: { path: string | undefined; shownAt: number; answeredAt?: number }[] = [];
  let open = 0;
  let maxOpen = 0;
  wc.send.mockImplementation((channel: string, request: ApprovalRequest) => {
    if (channel !== IPC_APPROVAL_REQUEST) return;
    const card: { path: string | undefined; shownAt: number; answeredAt?: number } = { path: (request.args as { path?: string } | undefined)?.path, shownAt: Date.now() };
    cards.push(card);
    open += 1;
    maxOpen = Math.max(maxOpen, open);
    setTimeout(async () => {
      if (choice === "allow-session") {
        const snapshot = gate.getRequestSnapshot(request.id);
        if (!snapshot) throw new Error("card without a pending snapshot");
        expect(snapshot.persistentAllowAllowed).toBe(true);
        await recordApproval(snapshot.toolName, canonicalStringify(snapshot.args), snapshot.source, {
          decision: "allow",
          scope: "session",
          sessionId: snapshot.sessionId,
          verdictAtApproval: snapshot.verdictAtApproval,
          nlJustification: null,
          trustOrigin: snapshot.trustOrigin,
          approvalCacheKey: approvalCacheKeyIdentity(snapshot.approvalCacheKey, snapshot.approvalMemory),
          workingDirectoryIdentity: snapshot.workingDirectoryIdentity,
          riskCeilingAtApproval: snapshot.riskCeilingAtApproval,
        });
      }
      open -= 1;
      card.answeredAt = Date.now();
      gate.resolveFromDesktopRenderer(request.id, {
        requestId: request.id, choice: choice === "allow-session" ? "allow-once" : choice, nonce: request.nonce, hmac: request.hmac,
      }, wc as never);
    }, answerAfterMs);
  });
  return { gate, cards, maxOpen: () => maxOpen };
}

function reads(project: string, names: string[]) {
  return names.map((name, i) => ({ id: `tu-${i}`, name: "read_file", input: { path: join(project, name) } }));
}

describe("ToolExecutor parallel read-only calls", () => {
  it("runs 4 read_file calls concurrently: wall time is about one delay, not four", async () => {
    const { project, manager } = workspace();
    const events: HandlerEvent[] = [];
    const registry = new ToolRegistry();
    registry.register(instrumentedRead(events, 200));
    const executor = new ToolExecutor(registry, undefined, manager());

    const startedAt = Date.now();
    const results = await executor.executeAll(
      reads(project, ["file-0.txt", "file-1.txt", "file-2.txt", "file-3.txt"]),
      { sessionId: "sess-par-4", executionCwd: project, permissionContext: userPermissionContext() },
    );
    const elapsed = Date.now() - startedAt;

    expect(results.map((result) => result.is_error)).toEqual([undefined, undefined, undefined, undefined]);
    expect(peakInFlight(events)).toBe(4);
    // Serial would be >= 800 ms of handler delay alone.
    expect(elapsed).toBeLessThan(600);
  }, 15000);

  it("returns results in tool_use order and delivers each completed result once", async () => {
    const { project, manager } = workspace();
    const events: HandlerEvent[] = [];
    const registry = new ToolRegistry();
    const tool = new ReadFileTool();
    const execute = tool.execute.bind(tool);
    // Later calls finish first: the slowest is the first.
    Object.defineProperty(tool, "execute", {
      value: async (input: { path: string }, ctx: Parameters<typeof execute>[1]) => {
        events.push({ kind: "start", id: input.path, at: Date.now() });
        const index = Number(/file-(\d)/.exec(input.path)?.[1]);
        await new Promise((resolve) => setTimeout(resolve, 40 * (4 - index)));
        events.push({ kind: "end", id: input.path, at: Date.now() });
        return execute(input, ctx);
      },
    });
    registry.register(tool);
    const executor = new ToolExecutor(registry, undefined, manager());
    const delivered: string[] = [];
    const uses = reads(project, ["file-0.txt", "file-1.txt", "file-2.txt", "file-3.txt"]);

    const results = await executor.executeAll(uses, {
      sessionId: "sess-par-order",
      executionCwd: project,
      permissionContext: userPermissionContext(),
      onToolResult: async (result: ToolResult) => { delivered.push(result.tool_use_id); },
    });

    expect(peakInFlight(events)).toBe(4);
    expect(results.map((result) => result.tool_use_id)).toEqual(uses.map((use) => use.id));
    expect(results.map((result, index) => result.content.includes(`content ${index}`))).toEqual([true, true, true, true]);
    // Delivery follows completion, so a finished result is persisted while a sibling still runs; the transcript
    // places each row at its call's position (conversation-loop-mid-stream-durability.test.ts).
    expect(delivered).toEqual([...uses].reverse().map((use) => use.id));
  }, 15000);

  it("a write after reads in one turn waits for every read to finish", async () => {
    const { project, manager } = workspace();
    const events: HandlerEvent[] = [];
    const registry = new ToolRegistry();
    registry.register(instrumentedRead(events, 120));
    registry.register(createDynamicTool({
      name: "write_probe",
      description: "write probe",
      source: "builtin",
      category: "write",
      isReadOnly: () => false,
      jsonSchema: { type: "object", properties: {} },
      execute: async () => {
        events.push({ kind: "start", id: "write", at: Date.now() });
        events.push({ kind: "end", id: "write", at: Date.now() });
        return { output: "wrote", isError: false };
      },
    }));
    const executor = new ToolExecutor(registry, undefined, manager("allow"));

    const results = await executor.executeAll(
      [...reads(project, ["file-0.txt", "file-1.txt"]), { id: "tu-w", name: "write_probe", input: {} }],
      { sessionId: "sess-par-write", executionCwd: project, permissionContext: userPermissionContext() },
    );

    expect(results.map((result) => result.is_error)).toEqual([undefined, undefined, undefined]);
    const writeStart = events.find((event) => event.kind === "start" && event.id === "write")?.at ?? Number.NaN;
    const readEnds = events.filter((event) => event.kind === "end" && event.id !== "write").map((event) => event.at);
    expect(readEnds).toHaveLength(2);
    for (const end of readEnds) expect(writeStart).toBeGreaterThanOrEqual(end);
    expect(peakInFlight(events.filter((event) => event.id !== "write"))).toBe(2);
  }, 15000);

  it("shows approval cards one at a time, in tool_use order", async () => {
    const { project, manager } = workspace();
    const events: HandlerEvent[] = [];
    const registry = new ToolRegistry();
    registry.register(instrumentedRead(events, 0));
    const { gate, cards, maxOpen } = answeringGate("allow-once", 80);
    const executor = new ToolExecutor(registry, undefined, manager(), undefined, gate);

    const results = await executor.executeAll(
      reads(project, [".env", "nested/.env"]),
      { sessionId: "sess-par-cards", executionCwd: project, permissionContext: userPermissionContext() },
    );

    expect(results.map((result) => result.is_error)).toEqual([undefined, undefined]);
    expect(cards.map((card) => card.path)).toEqual([join(project, ".env"), join(project, "nested/.env")]);
    expect(maxOpen()).toBe(1);
    expect(cards[1].shownAt).toBeGreaterThanOrEqual(cards[0].answeredAt ?? Number.POSITIVE_INFINITY);
  }, 15000);

  it("a session answer on the first card still covers a same-site web read later in the turn", async () => {
    const { project, manager } = workspace();
    const fetched: string[] = [];
    const registry = new ToolRegistry();
    const webFetch = createWebFetchTool(async () => { throw new Error("no network in this test"); });
    // Only the handler is replaced; the decision pipeline in front of it is the real one.
    Object.defineProperty(webFetch, "execute", {
      value: async (input: { url: string }) => {
        fetched.push(input.url);
        return { output: `fetched ${input.url}`, isError: false };
      },
    });
    registry.register(webFetch);
    const { gate, cards } = answeringGate("allow-session", 40);
    const permissions = manager();
    // No reviewer: the card is an unassessed ask whose answer may be remembered.
    wireJudgeForTest(permissions);
    const executor = new ToolExecutor(registry, undefined, permissions, undefined, gate);

    const results = await executor.executeAll(
      [
        { id: "tu-0", name: "web_fetch", input: { url: "https://docs.example.com/a" } },
        { id: "tu-1", name: "web_fetch", input: { url: "https://docs.example.com/b" } },
      ],
      { sessionId: "sess-par-memory", executionCwd: project, permissionContext: userPermissionContext() },
    );

    expect(results.map((result) => result.is_error)).toEqual([undefined, undefined]);
    expect(fetched).toEqual(["https://docs.example.com/a", "https://docs.example.com/b"]);
    // Serially the session answer covers the second call; ordered decisions keep that.
    expect(cards).toHaveLength(1);
  }, 15000);

  it("in a tainted turn keeps today's decisions: an in-project read runs, an out-of-project read asks", async () => {
    const { root, project, manager } = workspace();
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "outside\n");
    const decide = async (batch: boolean) => {
      const events: HandlerEvent[] = [];
      const registry = new ToolRegistry();
      registry.register(instrumentedRead(events, 0));
      const { gate, cards } = answeringGate("deny-once", 10);
      const executor = new ToolExecutor(registry, undefined, manager(), undefined, gate);
      const uses = [
        { id: "tu-0", name: "read_file", input: { path: join(project, "file-0.txt") } },
        { id: "tu-1", name: "read_file", input: { path: outside } },
        { id: "tu-2", name: "read_file", input: { path: join(project, "file-1.txt") } },
      ];
      const options = {
        sessionId: `sess-par-taint-${batch}`,
        executionCwd: project,
        permissionContext: userPermissionContext({ trustOrigin: "file-content", otherPrincipal: true }),
      };
      const results = batch
        ? await executor.executeAll(uses, options)
        : (await Promise.resolve().then(async () => {
            const out: ToolResult[] = [];
            for (const use of uses) out.push(...await executor.executeAll([use], options));
            return out;
          }));
      return { errors: results.map((result) => result.is_error === true), cards: cards.map((card) => card.path) };
    };

    const oneByOne = await decide(false);
    const together = await decide(true);
    expect(together).toEqual(oneByOne);
    expect(together.errors).toEqual([false, true, false]);
    expect(together.cards).toEqual([outside]);
  }, 15000);

  it("a call aborted mid-turn cancels its later siblings as today", async () => {
    const { project, manager } = workspace();
    const events: HandlerEvent[] = [];
    const registry = new ToolRegistry();
    registry.register(instrumentedRead(events, 0));
    const controller = new AbortController();
    const { gate, cards } = answeringGate("allow-once", 10_000);
    // Abort while the first card is open.
    const originalRequest = gate.requestAndWait.bind(gate);
    gate.requestAndWait = (request) => {
      setTimeout(() => controller.abort(new Error("user stop")), 20);
      return originalRequest(request);
    };
    const executor = new ToolExecutor(registry, undefined, manager(), undefined, gate);

    const results = await executor.executeAll(
      reads(project, [".env", "file-1.txt", "file-2.txt"]),
      { sessionId: "sess-par-abort", executionCwd: project, abortSignal: controller.signal, permissionContext: userPermissionContext() },
    );

    expect(cards.map((card) => card.path)).toEqual([join(project, ".env")]);
    expect(results.map((result) => result.is_error)).toEqual([true, true, true]);
    expect(events).toEqual([]);
  }, 15000);
});
