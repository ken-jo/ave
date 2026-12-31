import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { mkdir, mkdtemp, realpath, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { ConversationLoop } from "../conversation-loop.js";
import type { GenericMessage, LLMProvider, StreamEvent, StreamTurnParams } from "../llm/types.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { restoreCodeCheckpoint, withCodeCheckpoint } from "../../memory/code-checkpoints.js";
import { ToolRegistry } from "../../tools/registry.js";
import { EditFileTool, MoveFileTool, ReadFileTool, WriteFileTool } from "../../tools/file-tools.js";
import { makeConversationLoopDeps } from "./conversation-loop-test-helpers.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { fileReadKey, lookupFileRead, sha256Hex } from "../../tools/file-read-state.js";
import { makeConversationPermissionDeps, said, toolRound } from "./support/conversation-loop-fixtures.js";

let root: string;
beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ave-turn-checkpoint-")));
  vi.stubEnv("AVE_HOME", join(root, "state"));
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

describe("turn-owned code checkpoint integration", () => {
  it("makes the parent unavailable for child edits without retaining child turns", async () => {
    const file = join(root, "child.txt");
    const registry = new ToolRegistry();
    registry.register(new WriteFileTool());
    const memoryManager = new MemoryManager({ aveDir: join(root, "state") });
    const child = new ConversationLoop(makeConversationLoopDeps({
      memoryManager, toolRegistry: registry,
      getDefaultProject: () => ({ projectRoot: root, projectName: "checkpoint workspace" }),
    }));
    child.initializeConversation("subagent", { projectRoot: root, projectName: "checkpoint workspace" });
    let round = 0;
    const provider: LLMProvider = {
      vendor: "openai",
      async *streamTurn() {
        if (round++ === 0) {
          yield { type: "tool_call", id: "child-edit", name: "write_file", input: { path: file, content: "child" } };
          yield { type: "message_complete", stopReason: "tool_use" };
        } else yield { type: "message_complete", stopReason: "end_turn" };
      },
    };
    (child as unknown as { provider: LLMProvider }).provider = provider;
    const parentId = "parent";
    await withCodeCheckpoint({ sessionId: parentId, messageId: "spawn" }, () =>
      child.runTurn("Create the child file.", undefined, undefined, { ...userKeyboardTurn() }));
    expect(await readFile(file, "utf8")).toBe("child");
    expect(await restoreCodeCheckpoint(parentId, "spawn", { cwd: root, extraAllowedDirectories: [] })).toEqual({ ok: false, error: "code-checkpoint-unavailable" });
    const ledger = JSON.parse(await readFile(join(root, "state/code-checkpoints/turns.json"), "utf8"));
    expect(ledger.turns.map((turn: { sessionId: string }) => turn.sessionId)).toEqual([parentId]);
    await child.runTurn("Finish.", undefined, undefined, { ...userKeyboardTurn() });
    expect(JSON.parse(await readFile(join(root, "state/code-checkpoints/turns.json"), "utf8")).turns).toHaveLength(1);
  });

  it("binds native edits to durable user message identities through the real query and execution paths", async () => {
    const file = join(root, "source.txt");
    const registry = new ToolRegistry();
    registry.register(new ReadFileTool()); registry.register(new WriteFileTool()); registry.register(new EditFileTool());
    const rounds: StreamEvent[][] = [
      [{ type: "tool_call", id: "create-call", name: "write_file", input: { path: file, content: "created\r\n" } }, { type: "message_complete", stopReason: "tool_use" }],
      [{ type: "text_delta", text: "Created." }, { type: "message_complete", stopReason: "end_turn" }],
      [{ type: "tool_call", id: "read-call", name: "read_file", input: { path: file } }, { type: "message_complete", stopReason: "tool_use" }],
      [{ type: "tool_call", id: "edit-call", name: "edit_file", input: { path: file, oldText: "created", newText: "updated" } }, { type: "message_complete", stopReason: "tool_use" }],
      [{ type: "text_delta", text: "Updated." }, { type: "message_complete", stopReason: "end_turn" }],
    ];
    let index = 0;
    const provider: LLMProvider = {
      vendor: "openai",
      async *streamTurn() { yield* rounds[index++] ?? []; },
    };
    const memoryManager = new MemoryManager({ aveDir: join(root, "state") });
    const loop = new ConversationLoop(makeConversationLoopDeps({
      memoryManager, toolRegistry: registry,
      getDefaultProject: () => ({ projectRoot: root, projectName: "checkpoint workspace" }),
    }));
    (loop as unknown as { provider: LLMProvider }).provider = provider;
    await loop.runTurn("Create the source file.", undefined, undefined, { ...userKeyboardTurn() });
    const first = loop.getHistory().getMessages().find((message) => message.role === "user")!.meta!.messageId!;
    expect(await readFile(file, "utf8")).toBe("created\r\n");
    await loop.runTurn("Update the source file.", undefined, undefined, { ...userKeyboardTurn() });
    const second = loop.getHistory().getMessages().filter((message) => message.role === "user").at(-1)!.meta!.messageId!;
    expect(await readFile(file, "utf8")).toBe("updated\r\n");
    expect(await restoreCodeCheckpoint(loop.getSessionId(), second, { cwd: root, extraAllowedDirectories: [] })).toEqual({ ok: true });
    expect(await readFile(file, "utf8")).toBe("created\r\n");
    expect(await restoreCodeCheckpoint(loop.getSessionId(), first, { cwd: root, extraAllowedDirectories: [] })).toEqual({ ok: true });
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect((memoryManager.sessions.loadSession(loop.getSessionId()) as GenericMessage[] | null)?.filter((message) => message.role === "user").map((message) => message.meta?.messageId)).toEqual([first, second]);
  });
});

describe("file batches in a main conversation", () => {
  let project: string;
  beforeEach(async () => {
    project = join(root, "project");
    await mkdir(project);
  });
  afterEach(() => vi.restoreAllMocks());

  function conversation(rounds: StreamEvent[][], answer: "allow-once" | "deny-once") {
    const permissions = makeConversationPermissionDeps(answer);
    if (!permissions.permissionManager || !permissions.approvalGate) throw new Error("Missing permission fixture");
    permissions.permissionManager.setMode("strict");
    const approvals = vi.spyOn(permissions.approvalGate, "requestAndWait");
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(new ReadFileTool());
    toolRegistry.register(new EditFileTool());
    toolRegistry.register(new MoveFileTool());
    const memoryManager = new MemoryManager({ aveDir: join(root, "state") });
    const loop = new ConversationLoop(makeConversationLoopDeps({
      ...permissions, toolRegistry, memoryManager, compactNewMainSessions: true,
      getDefaultProject: () => ({ projectRoot: project, projectName: "File workspace" }),
    }));
    loop.initializeConversation();
    expect(loop.sessionToolHelp).toBe("compact-file-batches");
    const requests: StreamTurnParams[] = [];
    loop.provider = {
      vendor: "openai",
      async *streamTurn(request) {
        requests.push(request);
        yield* rounds[requests.length - 1] ?? [];
      },
    };
    return { loop, requests, approvals, sessions: memoryManager.sessions };
  }

  function calls(messages: GenericMessage[]) {
    return messages.flatMap(row => row.role === "assistant" ? row.toolCalls ?? [] : []);
  }

  function replies(messages: GenericMessage[]) {
    return messages.filter(row => row.role === "tool_result");
  }

  it("edits a file from a paired read and moves it in a later response, keeping individual receipts", async () => {
    const source = join(project, "draft.txt");
    const other = join(project, "notes.txt");
    const destination = join(project, "final.txt");
    await writeFile(source, "draft text\n");
    await writeFile(other, "second document\n");
    const read = { items: [source, other].map(path => ({ mode: "file", path })) };
    const edit = { items: [{ path: source, edits: [{ oldText: "draft", newText: "final" }] }] };
    const move = { items: [{ sourcePath: source, destinationPath: destination }] };
    const { loop, requests, sessions } = conversation([
      toolRound("read-pair", "read", read), toolRound("change", "edit", edit),
      toolRound("rename", "move", move), said("Done."),
    ], "allow-once");
    await loop.runTurn("Read both files, edit the draft and rename it.", undefined, undefined, userKeyboardTurn());
    expect(requests).toHaveLength(4);
    expect(requests[0].tools?.map(tool => tool.name)).toEqual(expect.arrayContaining(["read", "edit", "move"]));
    const wire = requests[3].messages;
    expect(calls(wire)).toEqual([
      { id: "read-pair", name: "read", input: read },
      { id: "change", name: "edit", input: edit },
      { id: "rename", name: "move", input: move },
    ]);
    expect(replies(wire).map(row => row.toolUseId)).toEqual(["read-pair", "change", "rename"]);
    expect(replies(wire).map(row => JSON.parse(row.content).items)).toMatchObject([
      [{ index: 0, ok: true, content: expect.stringContaining("draft text") },
        { index: 1, ok: true, content: expect.stringContaining("second document") }],
      [{ index: 0, ok: true }], [{ index: 0, ok: true }],
    ]);
    await expect(readFile(source)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(destination, "utf8")).toBe("final text\n");
    expect(await readFile(other, "utf8")).toBe("second document\n");
    const sessionId = loop.getSessionId();
    expect(lookupFileRead(sessionId, await fileReadKey(other))?.sha256).toBe(sha256Hex("second document\n"));
    const saved = sessions.loadSession(sessionId) as GenericMessage[];
    const native = calls(saved);
    expect(native.map(call => call.name)).toEqual(["read_file", "read_file", "edit_file", "move_file"]);
    expect(new Set(native.map(call => call.id)).size).toBe(4);
    expect(native.map(call => call.fileBatch?.id)).toEqual(["read-pair", "read-pair", "change", "rename"]);
    expect(replies(saved).map(row => row.toolUseId)).toEqual(native.map(call => call.id));
    const messageId = saved.find(row => row.role === "user")?.meta?.messageId;
    if (!messageId) throw new Error("Missing user message ID");
    expect(await restoreCodeCheckpoint(sessionId, messageId, { cwd: project, extraAllowedDirectories: [] })).toEqual({ ok: true });
    expect(await readFile(source, "utf8")).toBe("draft text\n");
    await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("denies only the sensitive read and returns one ordered response under the original call ID", async () => {
    const paths = [join(project, "first.txt"), join(project, ".env"), join(project, "last.txt")];
    const texts = ["first allowed", "withheld contents", "last allowed"];
    await Promise.all(paths.map((path, index) => writeFile(path, texts[index])));
    const input = { items: paths.map(path => ({ mode: "file", path })) };
    const { loop, requests, approvals, sessions } = conversation([
      toolRound("mixed", "read", input), said("Read the available files."),
    ], "deny-once");
    await loop.runTurn("Read the three files.", undefined, undefined, userKeyboardTurn());
    expect(requests).toHaveLength(2);
    expect(approvals).toHaveBeenCalledTimes(1);
    expect(approvals.mock.calls[0][0]).toMatchObject({ toolName: "read_file", args: { path: paths[1] } });
    const wire = requests[1].messages;
    expect(calls(wire)).toEqual([{ id: "mixed", name: "read", input }]);
    expect(replies(wire)).toMatchObject([{ toolUseId: "mixed", toolName: "read", isError: true }]);
    expect(JSON.parse(replies(wire)[0].content).items).toMatchObject([
      { index: 0, ok: true, content: expect.stringContaining(texts[0]) },
      { index: 1, ok: false },
      { index: 2, ok: true, content: expect.stringContaining(texts[2]) },
    ]);
    expect(JSON.stringify(wire)).not.toContain(texts[1]);
    const sessionId = loop.getSessionId();
    const saved = sessions.loadSession(sessionId) as GenericMessage[];
    expect(replies(saved).map(row => row.isError === true)).toEqual([false, true, false]);
    expect(replies(saved).map(row => row.toolUseId)).toEqual(calls(saved).map(call => call.id));
    expect(await Promise.all(paths.map(async path => !!lookupFileRead(sessionId, await fileReadKey(path)))))
      .toEqual([true, false, true]);
  });
});
