import { describe, expect, it, vi } from "vitest";
import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import { ApprovalGate } from "../../permissions/approval-gate.js";
import type { TailnetControllerAuthority } from "../../shared/chat-origin.js";
import { isUnattendedTurn, turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { createDynamicTool } from "../../tools/base.js";
import type { ToolExecutor } from "../../tools/executor.js";
import { ToolRegistry } from "../../tools/registry.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider } from "../llm/types.js";
import { makeBasicConversationLoopDeps, ScriptedTurnProvider } from "./support/conversation-loop-fixtures.js";

/** A turn on a host without a window, in which a tool runs once before and once after `between`. */
async function serveTurn({ paired, between }: { paired: boolean; between: (page: { connect: () => void; withdraw: () => void }) => void }) {
  const gate = new ApprovalGate(null, undefined, 0, undefined, { onDenied: vi.fn() });
  const toolRegistry = new ToolRegistry();
  const phone = remoteConnectionFixture({ phone: true });
  const seen: Array<{ call: string | undefined; hooks: string | undefined; unattended: boolean }> = [];
  let context: { approvalSurface?: string } | undefined;
  const look = () => seen.push({
    call: context?.approvalSurface, hooks: turnExtensionPolicyContext.getStore()?.approvalSurface, unattended: isUnattendedTurn(loop.getSessionId()),
  });
  const page = {
    connect: () => void gate.listRequestedOutputCards({
      id: "phone-page", login: "owner@example.com", canViewProject: () => false,
      authority: { isCurrent: () => phone.pairing.current, refreshCurrent: async () => phone.pairing.current },
      conversation: { sessionId: loop.getSessionId(), controller: phone.authority as TailnetControllerAuthority },
    }),
    withdraw: () => { phone.pairing.current = false; },
  };
  toolRegistry.register(createDynamicTool({
    name: "look_around", description: "Looks", source: "builtin", category: "read", jsonSchema: { type: "object", properties: {} },
    execute: async () => { look(); between(page); look(); return { output: "seen", isError: false }; },
  }));
  const loop: ConversationLoop = new ConversationLoop(makeBasicConversationLoopDeps({
    toolRegistry, approvalGate: gate, approvalSurface: "unavailable", disableSessionPersistence: true,
  }));
  const executor = (loop as unknown as { toolExecutor: ToolExecutor }).toolExecutor;
  const executeAll = executor.executeAll.bind(executor);
  vi.spyOn(executor, "executeAll").mockImplementation((uses, options) => { context = options?.permissionContext; return executeAll(uses, options); });
  (loop as { provider: LLMProvider | null }).provider = new ScriptedTurnProvider([
    [{ type: "tool_call", id: "look-1", name: "look_around", input: {} }, { type: "message_complete", stopReason: "tool_use" }],
    [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }],
  ]);
  await loop.runTurn("look", undefined, undefined, paired
    ? { inputOrigin: "tailnet-surface", remoteControllerAuthority: phone.in(loop.getSessionId()) } : { inputOrigin: "surface-user" });
  return seen;
}

describe("who can be asked while a turn runs on a host without a window", () => {
  it("has the sender from the moment their page connects", async () => {
    expect(await serveTurn({ paired: true, between: (page) => page.connect() })).toEqual([
      { call: "unavailable", hooks: "unavailable", unattended: false },
      { call: "interactive", hooks: "interactive", unattended: false },
    ]);
  });

  it("has nobody from the moment their pairing ends", async () => {
    expect(await serveTurn({ paired: true, between: (page) => { page.connect(); page.withdraw(); } })).toEqual([
      { call: "unavailable", hooks: "unavailable", unattended: false },
      { call: "unavailable", hooks: "unavailable", unattended: false },
    ]);
  });

  it("has nobody in a turn no paired person sent, also while a page shows the conversation", async () => {
    expect(await serveTurn({ paired: false, between: (page) => page.connect() })).toEqual([
      { call: "unavailable", hooks: "unavailable", unattended: false },
      { call: "unavailable", hooks: "unavailable", unattended: false },
    ]);
  });
});
