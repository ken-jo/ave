import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { makeMockWebContents, sentApprovalCards } from "../../__tests__/test-helpers.js";
import { ApprovalGate, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { approvalSurfaceRegistry, updateApprovalSurface } from "../../permissions/approval-surface-registry.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { createDynamicTool } from "../../tools/base.js";
import { ToolRegistry } from "../../tools/registry.js";
import type { StreamEvent } from "../llm/types.js";
import { SubAgentRunner } from "../subagent-runner.js";
import { makeSubagentLoopDeps, patchLoopProvider } from "./support/subagent-loop-fixtures.js";
import { makeTurnJournalStore } from "./support/conversation-loop-fixtures.js";

const NOT_OFFERED = ["ask_user_question", "memory_read", "memory_search", "memory_write", "routine_schedule", "terminal_read", "agent_spawn", "agent_send"];
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ave-own-computer-job-")); });
afterEach(async () => {
  updateApprovalSurface({ kind: "surface/focused", surface: null });
  vi.restoreAllMocks();
  await cleanupTmpDir(dir);
});

/** One call of a tool that always needs an answer in the default mode, on a computer set to `mode`. */
async function runJob({ mode, window, current = () => true, onCard }: {
  mode: "strict" | "auto" | "allow"; window: boolean; current?: () => boolean; onCard?: (gate: ApprovalGate, contents: ReturnType<typeof makeMockWebContents>) => void;
}) {
  const called = vi.fn(async () => ({ output: "sent", isError: false }));
  const registry = new ToolRegistry();
  for (const name of ["send_out", ...NOT_OFFERED]) {
    registry.register(createDynamicTool({ name, description: name, source: "builtin", category: "network", jsonSchema: { type: "object", properties: {} }, isReadOnly: () => false, execute: called }));
  }
  const contents = makeMockWebContents();
  const surface = testSurface(contents);
  updateApprovalSurface({ kind: "surface/focused", surface: window ? surface : null });
  const gate = new ApprovalGate((id) => approvalSurfaceRegistry.resolve(id));
  const manager = new PermissionManager(join(dir, "permissions.json"));
  manager.setMode(mode);
  const offered: string[][] = [];
  const turns: StreamEvent[][] = [
    [{ type: "tool_call", id: "call", name: "send_out", input: {} }, { type: "message_complete", stopReason: "tool_use" }],
    [{ type: "text_delta", text: "Finished" }, { type: "message_complete", stopReason: "end_turn" }],
  ];
  patchLoopProvider({ vendor: "openai", async *streamTurn({ tools }) { offered.push((tools ?? []).map(({ name }) => name)); yield* turns[offered.length - 1] ?? []; } });
  const runner = new SubAgentRunner({
    parentDeps: makeSubagentLoopDeps(registry, { approvalGate: gate, permissionManager: manager, authorizeProject: (projectRoot) => ({ projectRoot, projectName: "reports", isDefault: false }) }),
    toolRegistry: registry,
    subAgentMemoryManager: { ...makePromptMemorySource({}), sessions: { ...makeTurnJournalStore(), saveSession: async () => undefined, saveSessionMetadata: async () => undefined, listSessions: () => [], listSessionsPage: () => [] }, load: () => undefined } as never,
  });
  const refused: string[] = [];
  const running = runner.runOwnComputerJob({ id: crypto.randomUUID(), title: "laptop: June", text: "Sum up June", projectRoot: dir, authority: { kind: "own-computer", actorId: "own-computer:pairing", isCurrent: current } }, { onToolRefused: (name) => refused.push(name) });
  if (onCard) {
    await vi.waitFor(() => expect(gate.pendingCount).toBe(1));
    onCard(gate, contents);
  }
  const result = await running;
  gate.disposeAll();
  return { result, refused, called, offered, cards: sentApprovalCards<ApprovalRequest>(contents) };
}

it.each(["strict", "auto", "allow"] as const)("asks on this computer by the default mode while it is set to %s", async (mode) => {
  const { called, cards, refused, result, offered } = await runJob({ mode, window: true, onCard: (gate, contents) => {
    const [card] = sentApprovalCards<ApprovalRequest>(contents);
    assert(card);
    gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac }, testSurface(contents));
  } });
  expect(cards).toHaveLength(1);
  expect(called).toHaveBeenCalledOnce();
  expect(refused).toEqual([]);
  expect(result).toMatchObject({ ok: true, summary: "Finished" });
  expect(offered[0]).toContain("send_out");
  for (const name of NOT_OFFERED) expect(offered[0]).not.toContain(name);
});

it("refuses what nobody is there to answer, and goes on", async () => {
  const { called, cards, refused, result } = await runJob({ mode: "allow", window: false });
  expect(cards).toEqual([]);
  expect(called).not.toHaveBeenCalled();
  expect(refused).toEqual(["send_out"]);
  expect(result).toMatchObject({ ok: true, summary: "Finished" });
});

it("does not carry out an answer that came after the pairing was cut off", async () => {
  let current = true;
  const { called, refused } = await runJob({ mode: "strict", window: true, current: () => current, onCard: (gate, contents) => {
    current = false;
    const [card] = sentApprovalCards<ApprovalRequest>(contents);
    assert(card);
    gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac }, testSurface(contents));
  } });
  expect(called).not.toHaveBeenCalled();
  expect(refused).toEqual(["send_out"]);
});

it("does not start without a current pairing", async () => {
  const { result, called } = await runJob({ mode: "strict", window: true, current: () => false });
  expect(result.ok).toBe(false);
  expect(called).not.toHaveBeenCalled();
});
