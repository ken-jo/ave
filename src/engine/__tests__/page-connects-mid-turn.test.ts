import { join } from "node:path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import { ApprovalGate, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { aveHome } from "../../shared/ave-home.js";
import { __resetExtensionStartsForTest, deferExtensionStart, setExtensionStartAsker, turnExtensionStartSession } from "../../permissions/extension-start-consent.js";
import { bindRemoteControllerToSession, type RemoteControllerAuthority, type TailnetControllerAuthority } from "../../shared/chat-origin.js";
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

it("goes on with the turn after a refusal on the page", async () => {
  const cards: ApprovalRequest[] = [];
  const gate = new ApprovalGate(testSurface({ isDestroyed: () => false, send: (_channel: string, card: ApprovalRequest) => { if (card?.hmac) cards.push(card); } }), undefined, 0);
  onTestFinished(() => gate.disposeAll());
  const toolRegistry = new ToolRegistry();
  const execute = vi.fn();
  toolRegistry.register(createDynamicTool({
    name: "write_file", description: "Writes", source: "builtin", category: "write", pathFields: ["path"],
    jsonSchema: { type: "object", properties: { path: { type: "string" } } }, execute,
  }));
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry, approvalGate: gate, disableSessionPersistence: true }));
  const provider = new ScriptedTurnProvider([
    [{ type: "tool_call", id: "write-1", name: "write_file", input: { path: join(aveHome(), "settings.json") } }, { type: "message_complete", stopReason: "tool_use" }],
    [{ type: "text_delta", text: "another way" }, { type: "message_complete", stopReason: "end_turn" }],
  ]);
  (loop as { provider: LLMProvider | null }).provider = provider;
  const phone = remoteConnectionFixture({ phone: true });
  const page = {
    id: "phone-page", login: "owner@example.com", canViewProject: () => false, authority: { isCurrent: () => true, refreshCurrent: async () => true },
    conversation: { sessionId: loop.getSessionId(), controller: phone.authority as TailnetControllerAuthority },
  };
  const turn = loop.runTurn("change it", undefined, undefined, { inputOrigin: "surface-user" });
  await vi.waitFor(() => expect(cards).toHaveLength(1));
  const [card] = gate.listRequestedOutputCards(page);
  if (!("handle" in card)) throw new Error("Expected a card on the page");
  await expect(gate.resolveWithFreshIdentity(card.handle, "deny-once", page)).resolves.toBe("accepted");
  await expect(turn).resolves.toMatchObject({ text: "another way" });
  expect(execute).not.toHaveBeenCalled();
});

describe("an extension start that waits because nothing isolates it", () => {
  const ask = vi.fn(async (starts: readonly { key: string }[]) => new Map(starts.map(({ key }) => [key, "no" as const])));

  beforeEach(() => {
    __resetExtensionStartsForTest();
    setExtensionStartAsker({ ask, notify: vi.fn() });
    deferExtensionStart({ key: "mcp-stdio:files", kind: "mcp-stdio", label: "files", identity: "1", cause: "no-backend", retry: async () => undefined });
    onTestFinished(() => { __resetExtensionStartsForTest(); setExtensionStartAsker(undefined); ask.mockClear(); });
  });

  const turn = async (authority: (sessionId: string) => RemoteControllerAuthority, inputOrigin: "tailnet-surface" | "own-computer") => {
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ disableSessionPersistence: true }));
    (loop as { provider: LLMProvider | null }).provider = new ScriptedTurnProvider([[{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }]]);
    await loop.runTurn("go", undefined, undefined, { inputOrigin, remoteControllerAuthority: authority(loop.getSessionId()) });
  };

  it.each([true, false])("is asked about in a turn the owner sends from a paired device (phone: %s)", async (phone) => {
    await turn(remoteConnectionFixture({ phone }).in, "tailnet-surface");
    await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce());
  });

  it("is not asked about in a job from another computer", async () => {
    await turn((sessionId) => bindRemoteControllerToSession({ kind: "own-computer", actorId: "own-computer:office", computer: "Office", isCurrent: () => true }, sessionId), "own-computer");
    expect(ask).not.toHaveBeenCalled();
  });

  it.each([["the owner's page", true, true], ["a page whose pairing ended", false, false]])("has a person for a start during a turn of %s: %s", (_who, current, attended) => {
    const phone = remoteConnectionFixture({ phone: true });
    const remoteControllerAuthority = phone.in("chat");
    phone.pairing.current = current;
    const start = { at: 0 };
    expect(turnExtensionPolicyContext.run({ approvalSurface: "interactive", remoteControllerAuthority, start } as never, () => turnExtensionStartSession("chat").attended)).toBe(attended);
  });
});
