// A helper (sub-agent) records its edits in the turn that started it: undoing that turn takes them back too, and neither that turn nor
// a later one loses its own restore point. It begins as that turn stood, so it asks where the turn's own calls would. Whole turns through the
// real gate, with helpers inside the turn, in the background and continued by a later turn.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { allowOnceCardAnswer } from "../../__tests__/support/approval-card-answer.js";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { configureHostResources } from "../../main/host-resources.js";
import { restoreCodeCheckpoint, withCodeCheckpoint } from "../../memory/code-checkpoints.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { ApprovalGate, IPC_APPROVAL_REQUEST, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { __resetSessionStoreForTest } from "../../permissions/user-approval-store.js";
import { PermissionTestResources } from "../../permissions/__tests__/test-resources.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { createAgentSpawnTool } from "../../tools/agent-spawn.js";
import { createDynamicTool } from "../../tools/base.js";
import { DeleteFileTool, ReadFileTool, WriteFileTool } from "../../tools/file-tools.js";
import { ToolRegistry } from "../../tools/registry.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent } from "../llm/types.js";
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

const DONE: StreamEvent[] = [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }];
const helper = (part: number) => call("agent_spawn", { title: "Helper", instructions: `Do part ${part}` });
const HELPER = helper(0);

function open(background: boolean) {
  const root = realpathSync(resources.makeTmpDir("ave-helper-undo-"));
  const project = join(root, "project");
  mkdirSync(project);
  vi.stubEnv("AVE_HOME", join(root, "state"));
  const manager = new PermissionManager(join(root, "permissions.json"));
  manager.setMode("strict");
  const cards: string[] = [];
  const asked: string[] = [];
  const surface = testSurface({
    isDestroyed: () => false,
    send: (channel: string, card: ApprovalRequest) => {
      if (channel !== IPC_APPROVAL_REQUEST) return;
      cards.push(card.toolName);
      if (/_file$/u.test(card.toolName)) asked.push(`${card.toolName} ${basename(String((card.args as { path?: unknown }).path))}: ${card.allowedChoices?.join(", ")}`);
      queueMicrotask(() => { void gate.resolveWithFreshIdentity(card.id, allowOnceCardAnswer(card), { surface, frame: "main" }); });
    },
  });
  const gate = new ApprovalGate(surface);
  gates.push(gate);
  const toolRegistry = new ToolRegistry();
  for (const tool of [new ReadFileTool(), new WriteFileTool(), new DeleteFileTool()]) toolRegistry.register(tool);
  for (const [name, spec] of [["web_fetch", { source: "builtin", arbitraryEgress: true }], ["extension_lookup", { source: "mcp", mcpServerId: "notes", mcpReadOnlyHint: true }]] as const) {
    toolRegistry.register(createDynamicTool({ name, ...spec, description: "Content from outside", category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "write a file", isError: false }) }));
  }
  const memory = new MemoryManager({ aveDir: join(root, "helpers") });
  let maxRounds: number | undefined;
  let runner: SubAgentRunner | undefined;
  const helpers: Promise<void>[] = [];
  toolRegistry.register(createAgentSpawnTool({ getRunner: () => runner, emit: () => undefined, _onBackgroundCompletionForTest: (completion) => { helpers.push(completion); } }));
  const loop = new ConversationLoop({ ...makeBasicConversationLoopDeps({ toolRegistry, permissionManager: manager, disableSessionPersistence: true, approvalGate: gate }),
    supportsA2AParentDelivery: background });
  vi.spyOn(loop, "getSessionExecutionCwd").mockReturnValue(project);
  vi.spyOn(SubAgentRunner.prototype, "deliverToParent").mockResolvedValue(undefined as never);

  /** One message. The turn makes `own` calls; a helper it starts makes the calls of its part, once `hold` lets it. */
  const message = async (messageId: string, own: StreamEvent[][], parts: StreamEvent[][][] = [], hold: Promise<void> = Promise.resolve(), options: RunTurnOptions = userKeyboardTurn()) => {
    if (parts.length > 0) {
      const providers = parts.map((part) => new ScriptedTurnProvider([...part, DONE]));
      patchLoopProvider({ vendor: "openai", async *streamTurn(params: unknown) {
        await hold;
        const provider = providers.find((_provider, part) => JSON.stringify(params).includes(`Do part ${part}`));
        if (provider === undefined) throw new Error("A helper asked for a part it was not given");
        yield* provider.streamTurn();
      } });
      runner = new SubAgentRunner({
        parentDeps: makeSubagentLoopDeps(toolRegistry, { permissionManager: manager, approvalGate: gate, supportsA2AParentDelivery: background,
          authorizeProject: () => ({ projectRoot: project, projectName: "project", isDefault: false }),
          settingsService: { get: () => ({ ...fakeLlmSettings(), subAgentMaxRounds: maxRounds }), getSaved: () => ({ suggestedRepliesEnabled: false }), onChanged: () => () => undefined, getSecret: () => "test-key" } as never }),
        toolRegistry,
        subAgentMemoryManager: memory,
      });
    }
    (loop as unknown as { provider: LLMProvider | null }).provider = new ScriptedTurnProvider([...own, DONE]);
    await withCodeCheckpoint({ sessionId: loop.sessionId, messageId }, () => loop.runTurn("Go on", undefined, undefined, options));
  };
  /** A turn starts a helper that stops after one round; returns the call that continues it. */
  const startPaused = async (own: StreamEvent[][], round: StreamEvent[]) => {
    maxRounds = 1;
    await message("earlier", [...own, HELPER], [[round]]);
    await Promise.all(helpers);
    maxRounds = undefined;
    const [paused] = runner?.listRunStatuses(loop.sessionId) ?? [];
    return call("agent_spawn", { resumeId: paused.childSessionId, instructions: "Do part 0" });
  };
  return { message, cards, asked, manager, startPaused, helpersEnd: () => Promise.all(helpers), file: (name: string) => join(project, name),
    undo: (messageId: string) => restoreCodeCheckpoint(loop.sessionId, messageId, { cwd: project, extraAllowedDirectories: [] }) };
}
const writes = (file: string, content: string) => call("write_file", { path: file, content });
const reads = (file: string) => call("read_file", { path: file });
const text = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : null;

describe.each([["inside the turn", false], ["in the background", true]] as const)("a helper that works %s", (_kind, background) => {
  it("is undone together with the turn that started it, whose own edits keep their restore point", async () => {
    const { message, cards, helpersEnd, file, undo } = open(background);
    const [old, made, own, after, gone] = [file("old.txt"), file("made.txt"), file("own.txt"), file("after.txt"), file("gone.txt")];
    for (const path of [old, gone]) writeFileSync(path, "old");
    await message("first", [writes(own, "own"), HELPER, writes(after, "after")], [[reads(old), writes(old, "helper"), writes(made, "helper"), call("delete_file", { path: gone })]]);
    await helpersEnd();
    expect([old, made, own, after, gone].map(text)).toEqual(["helper", "helper", "own", "after", null]);
    // Nothing here asks: neither the conversation's own edits, before and after it started the helper, nor the helper's.
    expect(cards.filter((tool) => /_file$/u.test(tool))).toEqual([]);
    expect(await undo("first")).toEqual({ ok: true });
    expect([old, made, own, after, gone].map(text)).toEqual(["old", null, null, null, "old"]);
  });
});

describe("a helper that outlives its turn", () => {
  it("leaves later turns their restore points, and is undone with the turn that started it", async () => {
    const { message, cards, helpersEnd, file, undo } = open(true);
    const [first, later, helped] = [file("first.txt"), file("later.txt"), file("helped.txt")];
    let release = () => {};
    const hold = new Promise<void>((resolve) => { release = resolve; });
    await message("first", [writes(first, "first"), HELPER], [[writes(helped, "helper")]], hold);
    await message("later", [writes(later, "later")]);
    expect(cards.filter((tool) => tool === "write_file")).toEqual([]);
    // While the helper runs nothing is undone: it may still write.
    expect(await undo("later")).toEqual({ ok: false, error: "code-checkpoint-unavailable" });
    release();
    await helpersEnd();
    expect([first, later, helped].map(text)).toEqual(["first", "later", "helper"]);
    expect(await undo("later")).toEqual({ ok: true });
    expect([first, later, helped].map(text)).toEqual(["first", null, "helper"]);
    expect(await undo("first")).toEqual({ ok: true });
    expect([first, later, helped].map(text)).toEqual([null, null, null]);
  });

  it("refuses to undo rather than guess where it wrote over a later turn's edit", async () => {
    const { message, helpersEnd, file, undo } = open(true);
    const shared = file("shared.txt");
    writeFileSync(shared, "old");
    let release = () => {};
    const hold = new Promise<void>((resolve) => { release = resolve; });
    await message("first", [HELPER], [[reads(shared), writes(shared, "helper")]], hold);
    await message("later", [reads(shared), writes(shared, "later")]);
    release();
    await helpersEnd();
    expect(text(shared)).toBe("helper");
    for (const turn of ["later", "first"]) {
      expect(await undo(turn)).toEqual({ ok: false, error: "code-restore-conflict", conflictingFiles: [shared] });
    }
    expect(text(shared)).toBe("helper");
  });
});

it("undoes two helpers that wrote the same file, back to what it was before both", async () => {
  const { message, helpersEnd, file, undo } = open(true);
  const shared = file("shared.txt");
  writeFileSync(shared, "old");
  await message("first", [helper(0), helper(1)], [[reads(shared), writes(shared, "one")], [reads(shared), writes(shared, "two"), reads(shared), writes(shared, "two")]]);
  await helpersEnd();
  expect(["one", "two"]).toContain(text(shared));
  expect(await undo("first")).toEqual({ ok: true });
  expect(text(shared)).toBe("old");
});

it("records nothing for a helper that a turn from another agent started", async () => {
  const { message, cards, file, undo } = open(false);
  await message("first", [HELPER], [[writes(file("made.txt"), "helper")]], undefined, { inputOrigin: "agent-message" });
  expect(text(file("made.txt"))).toBe("helper");
  expect(cards).toContain("write_file");
  expect(await undo("first")).toEqual({ ok: false, error: "code-checkpoint-unavailable" });
});

describe("a helper asks where the turn that started or continued it would ask itself", () => {
  const ONCE = "allow-once, deny-once";
  const [WEB, EXTENSION] = [call("web_fetch", {}), call("extension_lookup", {})];
  const everything = [`delete_file gone.txt: ${ONCE}`, `write_file new.txt: ${ONCE}`, `write_file old.txt: ${ONCE}`];
  // Editing old.txt takes a read of it, so after a web page alone that edit is one after both.
  describe.each<[string, "strict" | "allow", (note: string) => StreamEvent[][], string[]]>([
    ["only a read", "strict", (note) => [reads(note)], []],
    ["a read and a web page", "strict", (note) => [reads(note), WEB], everything],
    ["a read and extension content", "strict", (note) => [EXTENSION, reads(note)], everything],
    ["only a web page", "strict", () => [WEB], everything.slice(2)],
    ["only a read, in Allow mode", "allow", (note) => [reads(note)], []],
    ["a read and a web page, in Allow mode", "allow", (note) => [reads(note), WEB], everything],
  ])("after %s", (_state, mode, held, expected) => {
    it.each(["the conversation itself", "a helper inside the turn", "a helper in the background", "a helper continued by a later turn"] as const)("%s", async (who) => {
      const { message, asked, manager, startPaused, helpersEnd, file } = open(who === "a helper in the background");
      manager.setMode(mode);
      const [note, old, gone] = [file("note.txt"), file("old.txt"), file("gone.txt")];
      for (const path of [note, old, gone]) writeFileSync(path, "old");
      const work = [call("delete_file", { path: gone }), writes(file("new.txt"), "new"), reads(old), writes(old, "new")];
      if (who === "the conversation itself") await message("now", [...held(note), ...work]);
      else {
        // The turn that first started the continued helper stood the other way round.
        const start = who === "a helper continued by a later turn" ? await startPaused(expected.length > 0 ? [] : [reads(note), WEB], reads(note)) : HELPER;
        await message("now", [...held(note), start], [work]);
        await helpersEnd();
      }
      expect([gone, file("new.txt"), old].map(text)).toEqual([null, "new", "new"]);
      // Owner answer 2027-01-01: the person's own turn goes on in Allow with what can be restored. A helper keeps the card, as for isolated project work.
      expect(asked).toEqual(who === "the conversation itself" && mode === "allow" ? [] : expected);
    });
  });
});
