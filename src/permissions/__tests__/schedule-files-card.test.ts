import { testSurface } from "../../__tests__/support/approval-surface.js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { futureIso, tempRoutinesStore } from "../../main/__tests__/routines-fixture.js";
import { ToolExecutor } from "../../tools/executor.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createRoutineScheduleTool } from "../../tools/routine-schedule.js";
import { PermissionManager } from "../permission-manager.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { makeMockWebContents, sentApprovalCards } from "../../__tests__/test-helpers.js";
import { ApprovalGate, type ApprovalDecision, type ApprovalRequest } from "../approval-gate.js";

withSourceHostResources();
const gates: ApprovalGate[] = [];
afterEach(() => { for (const gate of gates.splice(0)) gate.disposeAll(); });
function subject(offered = true) {
  const contents = makeMockWebContents();
  const gate = new ApprovalGate(testSurface(contents));
  gates.push(gate);
  const pending = gate.requestAndWait({ id: "schedule", category: "tool", source: "builtin", toolName: "routine_schedule", toolCategory: "write",
    args: { execution: "llm-session" }, reason: "ask", createdAt: Date.now(), sessionId: "conversation", ...(offered ? { scheduleFiles: { project: "notes" } } : {}) });
  const card = sentApprovalCards<ApprovalRequest>(contents)[0];
  const answer = (extra: Partial<ApprovalDecision>): ApprovalDecision => ({ requestId: "schedule", choice: "allow-once", nonce: card.nonce, hmac: card.hmac, ...extra });
  return { gate, pending, card, answer, desk: (extra: Partial<ApprovalDecision>) => gate.resolveFromDesktopRenderer("schedule", answer(extra), testSurface(contents)) };
}

it.each([[true, true], [false, false], [undefined, false]] as const)("takes the switch from the person's answer once (%s)", async (scheduleFilesOn, on) => {
  const f = subject();
  expect(f.card.scheduleFiles).toEqual({ project: "notes" });
  f.desk(scheduleFilesOn === undefined ? {} : { scheduleFilesOn });
  const decision = await f.pending;
  expect(decision.choice).toBe("allow-once");
  expect(f.gate.consumeScheduleFilesAnswer({ ...decision })).toBe(false);
  expect([f.gate.consumeScheduleFilesAnswer(decision), f.gate.consumeScheduleFilesAnswer(decision)]).toEqual([on, false]);
});

it.each([true, false])("gives the proposed schedule what the person left on its card (%s)", async (on) => {
  const { store, cleanup } = tempRoutinesStore();
  onTestFinished(cleanup);
  const contents = makeMockWebContents();
  const gate = new ApprovalGate(testSurface(contents));
  gates.push(gate);
  const registry = new ToolRegistry();
  registry.register(createRoutineScheduleTool(store, { projectRootForSession: () => "/work/notes", chatForSession: () => undefined, removeRoutine: async () => false }));
  const manager = new PermissionManager();
  manager.setMode("strict");
  const executor = new ToolExecutor(registry, undefined, manager, undefined, gate, undefined);
  const running = executor.executeAll([{ id: "call", name: "routine_schedule", input: { execution: "llm-session", prePrompt: "Tidy", schedule: { at: futureIso() } } }],
    { sessionId: "conversation", executionCwd: process.cwd(), permissionContext: { trustOrigin: "user-keyboard", additionalDirectories: [] } });
  await vi.waitFor(() => expect(sentApprovalCards<ApprovalRequest>(contents)).toHaveLength(1));
  const card = sentApprovalCards<ApprovalRequest>(contents)[0];
  expect(card.scheduleFiles).toEqual({ project: "notes" });
  gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac, scheduleFilesOn: on }, testSurface(contents));
  const [result] = await running;
  expect(result.is_error, String(result.content)).toBeFalsy();
  expect(store.list()[0]?.changesProjectFiles).toBe(on ? true : undefined);
});

it("keeps it off for an answer from anywhere but Ave's own window", async () => {
  const f = subject();
  f.gate.resolve("schedule", f.answer({ scheduleFilesOn: true }), "platform-bridge");
  expect(f.gate.consumeScheduleFilesAnswer(await f.pending)).toBe(false);
});

it("refuses an answer that names a switch the card did not show", async () => {
  const f = subject(false);
  f.desk({ scheduleFilesOn: true });
  expect((await f.pending).choice).toBe("deny-once");
});
