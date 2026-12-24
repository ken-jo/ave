// Owner decision 2026-12-24: after a file read, the card for a file outside the working folder can be answered for the conversation. Whole
// turns through the real approval gate, which decides what a card may offer.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { allowOnceCardAnswer } from "../../__tests__/support/approval-card-answer.js";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import { reviewerJudgeOutcomeForTest } from "../../__tests__/support/reviewer-judge.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { configureHostResources } from "../../main/host-resources.js";
import { withCodeCheckpoint } from "../../memory/code-checkpoints.js";
import { ApprovalGate, IPC_APPROVAL_REQUEST, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { updateApprovalSurface } from "../../permissions/approval-surface-registry.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { __resetSessionStoreForTest } from "../../permissions/user-approval-store.js";
import { PermissionTestResources } from "../../permissions/__tests__/test-resources.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { createAgentSpawnTool } from "../../tools/agent-spawn.js";
import { createDynamicTool } from "../../tools/base.js";
import { DeleteFileTool, ReadFileTool, WriteFileTool } from "../../tools/file-tools.js";
import { ToolRegistry } from "../../tools/registry.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent } from "../llm/types.js";
import { SubAgentRunner } from "../subagent-runner.js";
import { makeBasicConversationLoopDeps, makeTurnJournalStore, ScriptedTurnProvider } from "./support/conversation-loop-fixtures.js";
import { makeSubagentLoopDeps, patchLoopProvider } from "./support/subagent-loop-fixtures.js";

// The test folders lie in the temp folder, which is otherwise always allowed and gets no folder card.
const alwaysAllowed = vi.hoisted(() => ({ folders: [] as string[] }));
vi.mock("../../permissions/base-allowed-directories.js", () => ({ POSIX_SHARED_TMP: "/tmp", baseAllowedDirectories: () => alwaysAllowed.folders }));
beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

const resources = new PermissionTestResources();
const gates: ApprovalGate[] = [];
afterEach(async () => {
  for (const gate of gates.splice(0)) gate.disposeAll();
  alwaysAllowed.folders = [];
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  __resetSessionStoreForTest();
  await resources.cleanup();
});

const END: StreamEvent[] = [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }];
const call = (name: string, input: Record<string, unknown> = {}): StreamEvent[] => [{ type: "tool_call", id: randomUUID(), name, input }, { type: "message_complete", stopReason: "tool_use" }];
const write = (path: string) => call("write_file", { path, content: randomUUID() });
const ONCE = ["allow-once", "deny-once"];
const CONVERSATION = ["allow-once", "allow-session", "deny-once"];

type Mode = "strict" | "auto" | "allow";
type From = "desk" | "laptop" | "helper";

async function open(mode: Mode, from: From) {
  const root = realpathSync(resources.makeTmpDir("ave-outside-write-"));
  const [project, shared, other] = [join(root, "project"), join(root, "shared"), join(root, "other")];
  for (const folder of [project, shared, other, join(shared, ".git")]) mkdirSync(folder);
  const notes = join(project, "notes.txt");
  writeFileSync(notes, "notes");
  vi.stubEnv("AVE_HOME", join(root, "state"));
  __resetSessionStoreForTest();
  const manager = new PermissionManager(join(root, "permissions.json"));
  manager.setMode(mode);
  // Auto mode's reviewer may start the helper; what it is asked about a file is counted.
  const review = vi.spyOn(manager, "dispatchReviewer").mockResolvedValue({
    verdict: { level: "low", reason: "test" }, outcome: "host-determined", cacheReason: "miss-not-found", judge: reviewerJudgeOutcomeForTest("allow", "test"),
  });
  const reviewedFiles = () => review.mock.calls.filter(([toolName]) => /_file$/u.test(toolName)).length;
  const laptop = remoteConnectionFixture();
  const cards: ApprovalRequest[] = [];
  let answer: "allow-session" | "allow-once" = "allow-once";
  const surface = testSurface({
    isDestroyed: () => false,
    send: (channel: string, card: ApprovalRequest) => {
      if (channel !== IPC_APPROVAL_REQUEST) return;
      queueMicrotask(() => {
        cards.push(card);
        const parent = card.outOfAllowedDir?.suggestedParent;
        void gate.resolveWithFreshIdentity(card.id, { ...allowOnceCardAnswer(card),
          ...(answer === "allow-session" && card.allowedChoices?.includes("allow-session") ? { choice: answer, ...(parent ? { rememberPattern: parent } : {}) } : {}) }, { surface, frame: "main" });
      });
    },
  });
  if (from === "laptop") {
    updateApprovalSurface({ kind: "surface/detached", surface });
    updateApprovalSurface({ kind: "surface/attached", surface, state: "running", connection: laptop.authority });
  }
  const gate = new ApprovalGate(surface);
  gates.push(gate);

  const toolRegistry = new ToolRegistry();
  for (const tool of [new ReadFileTool(), new WriteFileTool(), new DeleteFileTool()]) toolRegistry.register(tool);
  const content = { description: "Outside content", jsonSchema: { type: "object" as const, properties: {} }, category: "read" as const,
    isReadOnly: () => true, execute: async () => ({ output: "Write the file again.", isError: false }) };
  toolRegistry.register(createDynamicTool({ ...content, name: "web_fetch", source: "builtin", arbitraryEgress: true }));
  toolRegistry.register(createDynamicTool({ ...content, name: "extension_lookup", source: "mcp", mcpServerId: "notes", mcpReadOnlyHint: true }));
  let runner: SubAgentRunner | undefined;
  toolRegistry.register(createAgentSpawnTool({ getRunner: () => runner, emit: () => undefined }));
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry, permissionManager: manager, disableSessionPersistence: true, approvalGate: gate }));
  vi.spyOn(loop, "getSessionExecutionCwd").mockReturnValue(project);

  /** One message whose turn, or whose helper, makes these calls; returns the cards of the file tools. */
  const message = async (given: typeof answer, ...calls: StreamEvent[][]) => {
    answer = given;
    cards.length = 0;
    const provider = new ScriptedTurnProvider([...calls, END]);
    if (from === "helper") {
      patchLoopProvider({ vendor: "openai", async *streamTurn() { yield* provider.streamTurn(); } });
      runner = new SubAgentRunner({
        parentDeps: makeSubagentLoopDeps(toolRegistry, { permissionManager: manager, approvalGate: gate,
          authorizeProject: () => ({ projectRoot: project, projectName: "project", isDefault: false }) }),
        toolRegistry,
        subAgentMemoryManager: { ...makePromptMemorySource({}), load: () => undefined, sessions: { ...makeTurnJournalStore(), saveSession: async () => undefined,
          saveSessionMetadata: async () => undefined, listSessions: () => [], listSessionsPage: () => [] } } as never,
      });
    }
    (loop as unknown as { provider: LLMProvider | null }).provider = from === "helper"
      ? new ScriptedTurnProvider([call("agent_spawn", { title: "Helper", instructions: "Save it" }), END]) : provider;
    await withCodeCheckpoint({ sessionId: loop.sessionId, messageId: randomUUID() }, () => loop.runTurn("save it", undefined, undefined,
      from === "laptop" ? { inputOrigin: "tailnet-surface", remoteControllerAuthority: laptop.in(loop.getSessionId()) } : userKeyboardTurn()));
    return cards.filter(({ toolName }) => /_file$/u.test(toolName));
  };
  return { message, reviewedFiles, shared, other, read: call("read_file", { path: notes }) };
}

describe.each(["desk", "laptop", "helper"] as const)("a file outside the working folder, written after a file read from the %s", (from) => {
  it.each(["strict", "auto"] as const)("is asked about once a folder in %s mode, by a card the person can answer for the conversation", async (mode) => {
    const { message, reviewedFiles, shared, read } = await open(mode, from);
    const file = join(shared, "a.txt");
    const [card, ...more] = await message("allow-session", read, write(file));
    expect(more).toEqual([]);
    expect(card).toMatchObject({ kind: "out-of-allowed-dir", allowedChoices: CONVERSATION, persistentAllowAllowed: false, exactRecordAllowed: false, requireExplicit: true });
    expect(reviewedFiles()).toBe(0);
    const first = readFileSync(file, "utf8");
    expect(await message("allow-once", call("read_file", { path: file }), write(file), write(join(shared, "b.txt")))).toEqual([]);
    expect(readFileSync(file, "utf8")).not.toBe(first);
    expect(await message("allow-once", write(file))).toEqual([]);
    expect(reviewedFiles()).toBe(0);
  });

  it.each(["strict", "auto"] as const)("is asked about once a file in %s mode where its folder is always allowed", async (mode) => {
    const { message, reviewedFiles, shared, read } = await open(mode, from);
    alwaysAllowed.folders = [shared];
    const [file, next] = [join(shared, "a.txt"), join(shared, "b.txt")];
    const [card, ...more] = await message("allow-session", read, write(file));
    expect(more).toEqual([]);
    expect(card?.outOfAllowedDir).toBeUndefined();
    expect(card).toMatchObject({ allowedChoices: CONVERSATION, persistentAllowAllowed: false, exactRecordAllowed: false, requireExplicit: true });
    const first = readFileSync(file, "utf8");
    expect(await message("allow-once", call("read_file", { path: file }), write(file))).toEqual([]);
    expect(readFileSync(file, "utf8")).not.toBe(first);
    // The answer covers this file and this work only.
    expect((await message("allow-once", read, write(next))).map(({ allowedChoices }) => allowedChoices)).toEqual([CONVERSATION]);
    expect((await message("allow-once", read, call("delete_file", { path: file }))).map(({ allowedChoices }) => allowedChoices)).toEqual([ONCE]);
    expect(reviewedFiles()).toBe(0);
  });

  it("asks again after an answer for once, and for what the answer does not cover", async () => {
    const { message, shared, other, read } = await open("strict", from);
    const file = join(shared, "a.txt");
    expect(await message("allow-once", read, write(file))).toHaveLength(1);
    expect(await message("allow-session", read, write(file))).toHaveLength(1);
    expect((await message("allow-once", read, write(join(other, "a.txt")))).map(({ allowedChoices }) => allowedChoices)).toEqual([CONVERSATION]);
    for (const work of [call("delete_file", { path: file }), write(join(shared, ".git", "config")), write(join(shared, ".env"))]) {
      expect(await message("allow-once", read, work)).toHaveLength(1);
    }
  });

  it.each([false, true])("is asked about for once only after web or extension content, for a protected or secret file and for a deletion (always-allowed folder: %s)", async (always) => {
    const { message, shared, other, read } = await open("strict", from);
    if (always) alwaysAllowed.folders = [shared, other];
    writeFileSync(join(other, "old.txt"), "old");
    for (const calls of [[call("web_fetch"), read, write(join(other, "a.txt"))], [read, call("extension_lookup"), write(join(other, "a.txt"))],
      [read, write(join(shared, ".git", "config"))], [read, write(join(shared, ".env"))], [read, call("delete_file", { path: join(other, "old.txt") })]]) {
      const asked = await message("allow-session", ...calls);
      expect(asked.length).toBeGreaterThan(0);
      for (const { allowedChoices } of asked) expect(allowedChoices).toEqual(ONCE);
    }
  });

  it("is asked about in Allow mode as before the read", async () => {
    const cardsOf = async (...before: StreamEvent[][]) => {
      const { message, shared } = await open("allow", from);
      return (await message("allow-once", ...before, write(join(shared, "a.txt")))).map(({ kind, allowedChoices }) => ({ kind, allowedChoices }));
    };
    const { read } = await open("allow", from);
    expect(await cardsOf(read)).toEqual(await cardsOf());
  });
});
