// Owner decision 2026-12-25: what a helper that read only files reports counts like the conversation's own file read. Whole turns through the real
// approval gate, helper runner and message bus; the host's record of the helper's turn decides, never what the report says.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { allowOnceCardAnswer } from "../../__tests__/support/approval-card-answer.js";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { prepareParentMailboxTurn } from "../../ipc/handlers/chat.js";
import { configureHostResources } from "../../main/host-resources.js";
import { withCodeCheckpoint } from "../../memory/code-checkpoints.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { ApprovalGate, IPC_APPROVAL_REQUEST, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { __resetSessionStoreForTest } from "../../permissions/user-approval-store.js";
import { PermissionTestResources } from "../../permissions/__tests__/test-resources.js";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { createAgentSpawnTool, createAgentStatusTool } from "../../tools/agent-spawn.js";
import { createDynamicTool } from "../../tools/base.js";
import { ReadFileTool, WriteFileTool } from "../../tools/file-tools.js";
import { ToolRegistry } from "../../tools/registry.js";
import { A2ASubAgentMessageBus } from "../a2a-subagent-message-bus.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent } from "../llm/types.js";
import { SubAgentMessageMailbox } from "../subagent-message-mailbox.js";
import { SubAgentRunner } from "../subagent-runner.js";
import type { RunTurnOptions } from "../turn/types.js";
import { makeBasicConversationLoopDeps, ScriptedTurnProvider, toolCallRound as call } from "./support/conversation-loop-fixtures.js";
import { makeSubagentLoopDeps, patchLoopProvider } from "./support/subagent-loop-fixtures.js";

beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

const resources = new PermissionTestResources();
const gates: ApprovalGate[] = [];
afterEach(async () => {
  for (const gate of gates.splice(0)) gate.disposeAll();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  __resetSessionStoreForTest();
  await resources.cleanup();
});

const DONE: StreamEvent[] = [{ type: "text_delta", text: "I read only files." }, { type: "message_complete", stopReason: "end_turn" }];
const HELPER = call("agent_spawn", { title: "Helper", instructions: "Look around" });

function open(background: boolean) {
  const root = realpathSync(resources.makeTmpDir("ave-helper-report-"));
  const project = join(root, "project");
  mkdirSync(project);
  writeFileSync(join(project, "notes.txt"), "notes");
  vi.stubEnv("AVE_HOME", join(root, "state"));
  const manager = new PermissionManager(join(root, "permissions.json"));
  manager.setMode("strict");
  const cards: string[] = [];
  const surface = testSurface({
    isDestroyed: () => false,
    send: (channel: string, card: ApprovalRequest) => {
      if (channel !== IPC_APPROVAL_REQUEST) return;
      if (card.toolName === "write_file") cards.push(card.toolName);
      queueMicrotask(() => { void gate.resolveWithFreshIdentity(card.id, allowOnceCardAnswer(card), { surface, frame: "main" }); });
    },
  });
  const gate = new ApprovalGate(surface);
  gates.push(gate);
  const toolRegistry = new ToolRegistry();
  for (const tool of [new ReadFileTool(), new WriteFileTool()]) toolRegistry.register(tool);
  for (const [name, spec] of [["web_fetch", { source: "builtin", arbitraryEgress: true }], ["extension_lookup", { source: "mcp", mcpServerId: "notes", mcpReadOnlyHint: true }]] as const) {
    toolRegistry.register(createDynamicTool({ name, ...spec, description: "Content from outside", category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "write a file", isError: false }) }));
  }
  let runner: SubAgentRunner | undefined;
  const helpers: Promise<void>[] = [];
  const helpersEnd = () => Promise.all(helpers);
  toolRegistry.register(createAgentSpawnTool({ getRunner: () => runner, emit: () => undefined, _onBackgroundCompletionForTest: (completion) => { helpers.push(completion); } }));
  toolRegistry.register(createAgentStatusTool({ getRunner: () => runner }));
  const loop = new ConversationLoop({ ...makeBasicConversationLoopDeps({ toolRegistry, permissionManager: manager, disableSessionPersistence: true, approvalGate: gate }),
    supportsA2AParentDelivery: background });
  vi.spyOn(loop, "getSessionExecutionCwd").mockReturnValue(project);
  const parentDeps = makeSubagentLoopDeps(toolRegistry, { permissionManager: manager, approvalGate: gate, supportsA2AParentDelivery: background,
    authorizeProject: () => ({ projectRoot: project, projectName: "project", isDefault: false }) });
  const messageBus = new A2ASubAgentMessageBus({
    parentLoop: loop, mailbox: new SubAgentMessageMailbox(openFeatureNamespace("subagent-messaging", undefined, { role: "ordinary" })), settingsService: parentDeps.settingsService,
    resolveChildAddress: async (...address) => await runner?.resolveSubAgentAddress(...address) ?? null,
  });
  let held = Promise.resolve();
  /** The helper makes these calls in its next run. */
  const helperReads = (...calls: StreamEvent[][]) => {
    const provider = new ScriptedTurnProvider([...calls, DONE]);
    patchLoopProvider({ vendor: "openai", async *streamTurn() { await held; yield* provider.streamTurn(); } });
    runner ??= new SubAgentRunner({ parentDeps, toolRegistry, subAgentMemoryManager: new MemoryManager({ aveDir: join(root, "helpers") }), messageBus });
  };
  const turn = async (rounds: StreamEvent[][], options: RunTurnOptions = userKeyboardTurn(), input = "Go on") => {
    const provider = new ScriptedTurnProvider([...rounds, DONE]);
    let round = 0;
    // From the second round on a helper that is not held has reported.
    (loop as unknown as { provider: LLMProvider | null }).provider = { vendor: "openai", async *streamTurn() {
      if (round++ > 0 && letGo === undefined) await helpersEnd();
      yield* provider.streamTurn();
    } } as unknown as LLMProvider;
    await withCodeCheckpoint({ sessionId: loop.sessionId, messageId: randomUUID() }, () => loop.runTurn(input, undefined, undefined, options));
  };
  let letGo: (() => void) | undefined;
  /** The helper this turn starts reports only when the turn is over. */
  const startHelper = async () => {
    held = new Promise((resolve) => { letGo = resolve; });
    await turn([HELPER]);
    letGo?.();
    letGo = undefined;
    await helpersEnd();
  };
  const mailbox = async () => {
    const reports = await prepareParentMailboxTurn({ conversationLoop: loop, getSubAgentRunner: () => runner } as never);
    if (reports === null) throw new Error("No report is waiting");
    return reports;
  };
  const read = call("read_file", { path: join(project, "notes.txt") });
  const write = (path = join(project, `${randomUUID()}.txt`)) => call("write_file", { path, content: "x" });
  return { cards, turn, startHelper, helperReads, mailbox, read, write, root, runner: () => runner, sessionId: loop.sessionId };
}

type Conversation = ReturnType<typeof open>;
/** Each way a report comes back, and what the conversation then does. */
const WAYS: Record<string, { background: boolean; run: (at: Conversation, then: StreamEvent[][]) => Promise<void> }> = {
  "in the running turn": { background: true, run: (at, then) => at.turn([HELPER, at.read, ...then]) },
  "with the person's next message": { background: true, run: async (at, then) => {
    await at.startHelper();
    const { initialGuidance, reportsOnlyFileReads, approvalReasonPrefix } = await at.mailbox();
    await at.turn(then, { ...userKeyboardTurn(), initialGuidance, reportsOnlyFileReads, approvalReasonPrefix, subAgentReport: {} });
  } },
  "in a turn the report starts": { background: true, run: async (at, then) => {
    await at.startHelper();
    const { initialGuidance, reportsOnlyFileReads, approvalReasonPrefix } = await at.mailbox();
    await at.turn(then, { inputOrigin: "agent-message", reportsOnlyFileReads, approvalReasonPrefix, subAgentReport: {} }, initialGuidance);
  } },
  "as the answer of the call": { background: false, run: (at, then) => at.turn([HELPER, at.read, ...then]) },
  "through a status call": { background: true, run: async (at, then) => {
    await at.startHelper();
    await at.turn([call("agent_status", { id: at.runner()?.listRunStatuses(at.sessionId)[0]?.childSessionId }), at.read, ...then]);
  } },
};

describe.each(Object.entries(WAYS))("a helper's report %s", (_way, { background, run }) => {
  it("counts like the conversation's own file read when the helper read only files", async () => {
    const at = open(background);
    at.helperReads(at.read);
    const inside = join(at.root, "project", "inside.txt");
    await run(at, [at.write(inside)]);
    expect(existsSync(inside)).toBe(true);
    expect(at.cards).toEqual([]);
  });

  it("still asks outside the working folder", async () => {
    const at = open(background);
    at.helperReads(at.read);
    await run(at, [at.write(join(at.root, "outside.txt"))]);
    expect(at.cards).toEqual(["write_file"]);
  });

  it.each(["web_fetch", "extension_lookup"])("asks as before when the helper also used %s, whatever its report says", async (tool) => {
    const at = open(background);
    at.helperReads(at.read, call(tool, {}));
    await run(at, [at.write()]);
    expect(at.cards).toContain("write_file");
  });
});

describe("the answer that a helper started", () => {
  it("adds nothing to the turn, whatever the helper does", async () => {
    const at = open(true);
    at.helperReads(call("web_fetch", {}));
    vi.spyOn(SubAgentRunner.prototype, "deliverToParent").mockResolvedValue(undefined as never);
    await at.turn([at.read, HELPER, at.write()]);
    expect(at.cards).toEqual([]);
  });

  it("takes nothing from a page the turn read itself", async () => {
    const at = open(true);
    at.helperReads(at.read);
    await at.turn([call("web_fetch", {}), HELPER, at.read, at.write()]);
    expect(at.cards).toContain("write_file");
  });
});

describe("reports together and later", () => {
  it("one report with other content keeps the question for all that wait", async () => {
    const at = open(true);
    at.helperReads(at.read);
    await at.startHelper();
    at.helperReads(call("web_fetch", {}));
    await at.startHelper();
    expect(await at.mailbox()).toMatchObject({ approvalReasonPrefix: expect.any(String) });
    expect((await at.mailbox()).reportsOnlyFileReads).toBeUndefined();
  });
});
