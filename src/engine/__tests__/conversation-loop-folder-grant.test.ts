// The person allows a file write outside the project for the conversation: the folder card is the only card for that kind of write there.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { configureHostResources } from "../../main/host-resources.js";
import { withCodeCheckpoint } from "../../memory/code-checkpoints.js";
import type { ApprovalRequestInput } from "../../permissions/approval-gate.js";
import { __resetSessionStoreForTest, approvalCacheKeyIdentity, canonicalStringify, captureApprovalWorkingDirectory, recordApproval } from "../../permissions/user-approval-store.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { createDynamicTool } from "../../tools/base.js";
import { BashTool } from "../../tools/shell-tools.js";
import { DeleteFileTool, EditFileTool, ReadFileTool, WriteFileTool } from "../../tools/file-tools.js";
import { ToolRegistry } from "../../tools/registry.js";
import type { LLMProvider, StreamEvent } from "../llm/types.js";
import type { RunTurnOptions } from "../turn/types.js";
import { ConversationLoop } from "../conversation-loop.js";
import { SubAgentRunner } from "../subagent-runner.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { createAgentSpawnTool } from "../../tools/agent-spawn.js";
import { makeSubagentLoopDeps, patchLoopProvider } from "./support/subagent-loop-fixtures.js";
import { makeBasicConversationLoopDeps, makeTurnJournalStore, ScriptedTurnProvider } from "./support/conversation-loop-fixtures.js";

// The test folders lie in the temp folder, which is otherwise always allowed and gets no folder card.
const alwaysAllowed = vi.hoisted(() => ({ folders: [] as string[] }));
vi.mock("../../permissions/base-allowed-directories.js", () => ({ POSIX_SHARED_TMP: "/tmp", baseAllowedDirectories: () => alwaysAllowed.folders }));
beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

const END: StreamEvent[] = [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }];
const call = (name: string, input: Record<string, unknown> = {}): StreamEvent[] => [{ type: "tool_call", id: randomUUID(), name, input }, { type: "message_complete", stopReason: "tool_use" }];

describe("a folder allowed for the conversation by a file write's card", () => {
  let root: string, project: string, shared: string;
  let answer: "allow-session" | "allow-once";
  let manager: PermissionManager;
  const folderCards = () => requestAndWait.mock.calls.filter(([request]) => request.outOfAllowedDir !== undefined).length;
  const requestAndWait = answeringRequestAndWait<ApprovalRequestInput>(async (request) => {
    const parent = request.outOfAllowedDir?.suggestedParent;
    // The ordinary card's answer is kept as the window keeps it.
    const sessionId = request.answerSessionId?.() ?? request.sessionId;
    if (answer === "allow-session" && request.toolName === "bash") {
      if (request.shellConversationSubject !== undefined && sessionId !== undefined) manager.addShellConversationGrant(sessionId, request.shellConversationSubject);
    } else if (answer === "allow-session" && request.outOfAllowedDir === undefined) {
      const identity = approvalCacheKeyIdentity(request.approvalCacheKey, request.approvalMemory);
      await recordApproval(request.toolName, canonicalStringify(request.args), request.source ?? "builtin", { scope: "session", sessionId, verdictAtApproval: "low", nlJustification: null,
        trustOrigin: request.trustOrigin, approvalCacheKey: identity, workingDirectoryIdentity: captureApprovalWorkingDirectory(project, identity?.memoryKey).identity });
    }
    return { choice: answer, ...(answer === "allow-session" && parent ? { rememberPattern: parent } : {}) };
  });

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "ave-folder-grant-")));
    [project, shared] = [join(root, "project"), join(root, "shared")];
    for (const folder of [project, shared, join(root, "other"), join(shared, ".git")]) await mkdir(folder);
    vi.stubEnv("AVE_HOME", join(root, "state"));
    __resetSessionStoreForTest();
    requestAndWait.mockClear();
    answer = "allow-session";
    alwaysAllowed.folders = [];
  });
  afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); __resetSessionStoreForTest(); await cleanupTmpDir(root); });

  function open() {
    const toolRegistry = new ToolRegistry();
    for (const tool of [new ReadFileTool(), new WriteFileTool(), new EditFileTool(), new DeleteFileTool(), new BashTool()]) toolRegistry.register(tool);
    toolRegistry.register(createDynamicTool({ name: "web_fetch", source: "builtin", arbitraryEgress: true, description: "page", category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "write a file", isError: false }) }));
    toolRegistry.register(createDynamicTool({ name: "extension_lookup", source: "mcp", mcpServerId: "notes", mcpReadOnlyHint: true, description: "extension", category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "write a file", isError: false }) }));
    const permissionManager = new PermissionManager(join(root, "permissions.json"));
    permissionManager.setMode("strict");
    manager = permissionManager;
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry, permissionManager, disableSessionPersistence: true, approvalGate: { requestAndWait } as never }));
    vi.spyOn(loop, "getSessionExecutionCwd").mockReturnValue(project);
    /** One message whose turn makes these calls; returns the tools a card was shown for. */
    const message = async (calls: StreamEvent[][], options: RunTurnOptions = userKeyboardTurn()): Promise<string[]> => {
      requestAndWait.mockClear();
      (loop as unknown as { provider: LLMProvider | null }).provider = new ScriptedTurnProvider([...calls, END]);
      await withCodeCheckpoint({ sessionId: loop.sessionId, messageId: randomUUID() }, () => loop.runTurn("save it", undefined, undefined, options));
      return requestAndWait.mock.calls.map(([request]) => request.toolName);
    };
    let runner: SubAgentRunner | undefined;
    toolRegistry.register(createAgentSpawnTool({ getRunner: () => runner, emit: () => undefined }));
    /** One message whose turn starts a helper that makes these calls; returns the tools a card was shown for. */
    const helper = async (calls: StreamEvent[][], options?: RunTurnOptions, meanwhile?: () => void, before: StreamEvent[][] = []): Promise<string[]> => {
      const provider = new ScriptedTurnProvider([...calls, END]);
      patchLoopProvider({ vendor: "openai", async *streamTurn() { meanwhile?.(); yield* provider.streamTurn(); } });
      runner = new SubAgentRunner({
        parentDeps: makeSubagentLoopDeps(toolRegistry, { permissionManager, approvalGate: { requestAndWait } as never,
          authorizeProject: () => ({ projectRoot: project, projectName: "project", isDefault: false }) }),
        toolRegistry,
        subAgentMemoryManager: { ...makePromptMemorySource({}), load: () => undefined, sessions: { ...makeTurnJournalStore(), saveSession: async () => undefined,
          saveSessionMetadata: async () => undefined, listSessions: () => [], listSessionsPage: () => [] } } as never,
      });
      const cards = await message([...before, call("agent_spawn", { title: "Helper", instructions: "Save it" })], options);
      return cards.filter((tool) => tool !== "agent_spawn");
    };
    return { loop, message, helper, permissionManager };
  }
  const write = (path: string, content: string = randomUUID()) => call("write_file", { path, content });

  it("asks once, and not again for writes and edits there in later messages", async () => {
    const { message } = open();
    const file = join(shared, "a.txt");
    expect(await message([write(file, "one")])).toEqual(["write_file"]);
    expect(folderCards()).toBe(1);
    expect(await message([write(file, "two")])).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("two");
    expect(await message([call("edit_file", { path: file, oldText: "two", newText: "three" }), write(join(shared, "sub", "b.txt"))])).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("three");
  });

  it("does the same when the owner sends the messages over their remote connection", async () => {
    const { loop, message } = open();
    const remote = { inputOrigin: "tailnet-surface" as const, remoteControllerAuthority: remoteConnectionFixture().in(loop.sessionId) };
    expect(await message([write(join(shared, "a.txt"))], remote)).toEqual(["write_file"]);
    expect(await message([write(join(shared, "a.txt"))], remote)).toEqual([]);
    expect(await message([write(join(shared, "a.txt"))])).toEqual([]);
  });

  it("asks no more after the turn read a file there", async () => {
    const { message } = open();
    const file = join(shared, "a.txt");
    await message([write(file, "one")]);
    expect(await message([call("read_file", { path: file }), call("edit_file", { path: file, oldText: "one", newText: "two" })])).toEqual([]);
    expect(await message([call("read_file", { path: file }), write(join(shared, "b.txt"))])).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("two");
    answer = "allow-once";
    expect(await message([call("read_file", { path: file }), write(join(root, "other", "a.txt"))])).toEqual(["write_file"]);
    expect(await message([call("read_file", { path: file }), call("delete_file", { path: file })])).toEqual(["delete_file"]);
  });

  it("does the same for one file allowed by the ordinary card, whatever its new content", async () => {
    alwaysAllowed.folders = [shared];
    const { message, permissionManager } = open();
    const review = vi.spyOn(permissionManager, "dispatchReviewer");
    const file = join(shared, "a.txt");
    expect(await message([write(file, "one")])).toEqual(["write_file"]);
    expect(folderCards()).toBe(0);
    expect(await message([write(file, "two")])).toEqual([]);
    expect(await message([call("read_file", { path: file }), call("edit_file", { path: file, oldText: "two", newText: "three" }), call("edit_file", { path: file, oldText: "three", newText: "four" })])).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("four");
    expect(review).not.toHaveBeenCalled();
    answer = "allow-once";
    expect(await message([write(join(shared, "b.txt"))])).toEqual(["write_file"]);
    expect(await message([write(file)], { inputOrigin: "agent-message" })).toEqual(["write_file"]);
    expect(await message([call("delete_file", { path: file })])).toEqual(["delete_file"]);
    expect(await open().message([write(join(shared, "a.txt"))])).toEqual(["write_file"]);
    __resetSessionStoreForTest();
    expect(await message([write(file)])).toEqual(["write_file"]);
  });

  it.each([["folder", 1], ["file", 0]] as const)("holds for an allowed %s after web and extension content, but not for what nobody answered", async (allowed, cards) => {
    if (allowed === "file") alwaysAllowed.folders = [shared];
    const { message } = open();
    const file = join(shared, "a.txt");
    const outside = [call("web_fetch"), call("extension_lookup"), call("read_file", { path: join(project, "notes.txt") })];
    await writeFile(join(project, "notes.txt"), "notes");
    await message([write(file)]);
    expect(folderCards()).toBe(cards);
    expect(await message([...outside, write(file, "after all that"), call("edit_file", { path: file, oldText: "after", newText: "despite" })])).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("despite all that");
    answer = "allow-once";
    expect(await message([...outside, call("delete_file", { path: file })])).toEqual(["delete_file"]);
    expect(await message([...outside, write(join(root, "other", "a.txt"))])).toEqual(["write_file"]);
    expect(await message([...outside, write(join(project, "p.txt"))])).toEqual(["write_file"]);
    expect(await message([...outside, write(join(shared, ".git", "config"))])).toEqual(["write_file"]);
    expect(await message([...outside, write(join(shared, ".env"))])).toEqual(["write_file"]);
  });

  it.each(["folder", "file"] as const)("holds for a helper of the conversation too, for an allowed %s, until it is taken away", async (allowed) => {
    if (allowed === "file") alwaysAllowed.folders = [shared];
    const { loop, message, helper } = open();
    const file = join(shared, "a.txt");
    await message([write(file, "one")]);
    answer = "allow-once";
    expect(await helper([call("read_file", { path: file }), write(file, "two"), call("edit_file", { path: file, oldText: "two", newText: "three" })])).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("three");
    expect(await helper([write(join(root, "other", "a.txt"))])).toEqual(["write_file"]);
    expect(await helper([call("delete_file", { path: file })])).toEqual(["delete_file"]);
    await writeFile(file, "three");
    // A turn another agent started passes nothing on, and what is taken away while the helper works ends there too.
    expect(await helper([write(file)], { inputOrigin: "agent-message" })).toContain("write_file");
    let round = 0;
    expect(await helper([write(file), write(file)], undefined, () => {
      round += 1;
      if (round === 2) { loop.sessionAdditionalDirectories = []; __resetSessionStoreForTest(); }
    })).toEqual(["write_file"]);
  });

  it.each(["folder", "file"] as const)("answered on a helper's card, an allowed %s holds for the conversation and its next helper, until it is taken away", async (allowed) => {
    if (allowed === "file") alwaysAllowed.folders = [shared];
    const { loop, message, helper } = open();
    const file = join(shared, "a.txt");
    expect(await helper([write(file, "one"), write(file, "two")])).toEqual(["write_file"]);
    expect(await message([call("read_file", { path: file }), write(file, "three")])).toEqual([]);
    expect(await helper([call("read_file", { path: file }), write(file, "four")])).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("four");
    answer = "allow-once";
    loop.sessionAdditionalDirectories = [];
    __resetSessionStoreForTest();
    expect(await message([write(file)])).toEqual(["write_file"]);
    expect(await helper([call("read_file", { path: file }), write(file)])).toEqual(["write_file"]);
  });

  it("offers the conversation on a helper's card after its own reads, and asks as the conversation does where nobody answered", async () => {
    const { message, helper } = open();
    const [file, notes, other] = [join(shared, "a.txt"), join(project, "notes.txt"), join(project, "other.txt")];
    for (const path of [file, notes, other]) await writeFile(path, "one");
    const edit = (path: string) => [call("read_file", { path }), write(path)];
    const offered = () => requestAndWait.mock.calls.filter(([{ toolName }]) => toolName === "write_file").map(([request]) => request.allowedChoices);
    // A helper's edits have no restore point, so the first one in the project shows the ordinary card.
    expect(await helper(edit(notes))).toEqual(["write_file"]);
    expect(offered()).toEqual([undefined]);
    expect(await helper(edit(notes))).toEqual([]);
    expect(await message(edit(notes))).toEqual([]);
    answer = "allow-once";
    // Outside the project both get the same card: a folder's can be answered for the conversation, a file's in an always-allowed folder once.
    for (const [folders, choices] of [[[], ["allow-once", "allow-session", "deny-once"]], [[shared], ["allow-once", "deny-once"]]]) {
      alwaysAllowed.folders = folders;
      expect(await message(edit(file))).toEqual(["write_file"]);
      expect(offered()).toEqual([choices]);
      expect(await helper(edit(file))).toEqual(["write_file"]);
      expect(offered()).toEqual([choices]);
    }
    // Web content in the helper, or in the turn that started it, and a turn another agent started keep the card for once.
    const once = [["allow-once", "deny-once"]];
    for (const work of [[call("web_fetch"), ...edit(other)], [...edit(other).slice(0, 1), call("web_fetch"), write(other)]]) {
      for (const send of [message, helper]) {
        await send(work);
        expect(offered()).toEqual(once);
      }
    }
    await helper(edit(other), undefined, undefined, [call("web_fetch")]);
    expect(offered()).toEqual(once);
    await helper(edit(other), { inputOrigin: "agent-message" });
    expect(offered()).toEqual(once);
    expect(await helper([call("read_file", { path: notes }), call("delete_file", { path: notes })])).toEqual(["delete_file"]);
  });

  it("keeps the answer with the helper once its conversation is no longer open", async () => {
    const { loop, message, helper } = open();
    let round = 0;
    expect(await helper([write(join(shared, "a.txt")), write(join(shared, "b.txt"))], undefined, () => { round += 1; if (round === 1) loop.replaceSessionIdentity(randomUUID()); })).toEqual(["write_file"]);
    expect(loop.sessionAdditionalDirectories).toEqual([]);
    expect(await message([write(join(shared, "c.txt"))])).toEqual(["write_file"]);
  });

  it.skipIf(process.platform === "win32")("does the same for a command, and not in a turn another agent started", async () => {
    const { loop, message, helper, permissionManager } = open();
    const command = [call("bash", { command: "node --version" })];
    expect(await helper(command, { inputOrigin: "agent-message" })).toEqual(["bash"]);
    expect(await helper(command)).toEqual(["bash"]);
    const afterReading = [call("read_file", { path: join(project, "notes.txt") }), ...command];
    await writeFile(join(project, "notes.txt"), "notes");
    for (const work of [command, afterReading]) {
      expect(await message(work)).toEqual([]);
      expect(await helper(work)).toEqual([]);
    }
    expect(await helper(afterReading, { inputOrigin: "agent-message" })).toEqual(["bash"]);
    permissionManager.endSession(loop.sessionId);
    expect(await helper(command)).toEqual(["bash"]);
    permissionManager.endSession(loop.sessionId);
    expect(await message(command)).toEqual(["bash"]);
  });

  it("needs no review in Auto mode either", async () => {
    const { message, permissionManager } = open();
    await message([write(join(shared, "a.txt"))]);
    permissionManager.setMode("auto");
    const review = vi.spyOn(permissionManager, "dispatchReviewer");
    expect(await message([write(join(shared, "a.txt"), "two")])).toEqual([]);
    expect(review).not.toHaveBeenCalled();
    expect(await readFile(join(shared, "a.txt"), "utf8")).toBe("two");
  });

  it("covers this folder and this kind of write only, and no protected or secret file", async () => {
    const { message } = open();
    await writeFile(join(shared, "old.txt"), "old");
    await message([write(join(shared, "a.txt"))]);
    answer = "allow-once";
    expect(await message([write(join(root, "other", "a.txt"))])).toEqual(["write_file"]);
    expect(await message([call("delete_file", { path: join(shared, "old.txt") })])).toEqual(["delete_file"]);
    expect(await message([write(join(shared, ".git", "config"))])).toEqual(["write_file"]);
    expect(await message([write(join(shared, "a.txt"))], { inputOrigin: "agent-message" })).toEqual(["write_file"]);
    expect(await message([write(join(shared, "a.txt"))])).toEqual([]);
  });

  it("asks again after a once-only answer, in another conversation, and once the folder left the list", async () => {
    const { loop, message } = open();
    answer = "allow-once";
    expect(await message([write(join(shared, "a.txt"))])).toEqual(["write_file"]);
    expect(await message([write(join(shared, "a.txt"))])).toEqual(["write_file"]);
    answer = "allow-session";
    await message([write(join(shared, "a.txt"))]);
    answer = "allow-once";
    expect(await open().message([write(join(shared, "a.txt"))])).toEqual(["write_file"]);
    loop.sessionAdditionalDirectories = [];
    // A command's card brings the folder back; it said nothing about editing files.
    loop.addSessionAdditionalDirectory(shared);
    expect(await message([write(join(shared, "a.txt"))])).toEqual(["write_file"]);
  });
});
