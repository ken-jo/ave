// Keep the cached prompt stable; varying turn facts are written into the turn's user message once and repeated.
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConversationLoop } from "../conversation-loop.js";
import type { GenericMessage, LLMProvider, StreamEvent, StreamTurnParams } from "../llm/types.js";
import { ToolRegistry } from "../../tools/registry.js";
import { SystemPromptBuilder } from "../../prompts/system-prompt-builder.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { createCallTool } from "../../tools/call-tool.js";
import { createToolSearchTool } from "../../tools/tool-search.js";
import { BashTool } from "../../tools/shell-tools.js";
import { ApplyPatchTool, createFileTools, EditFileTool, ReadFileTool } from "../../tools/file-tools.js";
import { createReadToolResultChunkTool } from "../../tools/tool-result-chunk.js";
import { prepareMarkedToolResultsForWire } from "../wire-serialize.js";
import { makeBasicConversationLoopDeps, said, ScriptedTurnProvider, toolRound } from "./support/conversation-loop-fixtures.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";

import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createChatGroupLifecycle } from "../../boot/chat-group-lifecycle.js";
import {
  createConversationLoop,
  createRoutineConversationLoop,
  createSideChatConversationLoop,
} from "../../boot/conversation.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { t } from "../../i18n/index.js";
import { runExecTurn } from "../../main/exec-mode.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { ApprovalGate } from "../../permissions/approval-gate.js";
import { issueUnattendedTurnAuthority } from "../../shared/authorization-required.js";
import { RoutineEngine } from "../../routines/routine-engine.js";
import { compactBuiltinHelp } from "../../tools/compact-builtin-help.js";
import { createDynamicTool } from "../../tools/base.js";
import { patchLoopProvider } from "./support/subagent-loop-fixtures.js";
import { metadataIfReadable } from "../../memory/session-metadata-read.js";

const offlineFetch: typeof fetch = async () => Response.error();

class RecordingProvider implements LLMProvider {
  readonly vendor = "claude" as const;
  readonly requests: StreamTurnParams[] = [];

  constructor(private readonly firstTurn?: StreamEvent[]) {}

  async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
    this.requests.push(input);
    if (this.requests.length === 1 && this.firstTurn) {
      yield* this.firstTurn;
      return;
    }
    yield { type: "text_delta", text: `answer ${this.requests.length}` };
    yield { type: "message_complete", stopReason: "end_turn" };
  }
}

function makeLoop(provider: LLMProvider): { loop: ConversationLoop; builder: SystemPromptBuilder } {
  const builder = new SystemPromptBuilder({
    memoryManager: makePromptMemorySource({
      getAgentsMd: () => "# Project rules",
      getPromptMemoryIndex: () => "- [Release](./release.md)",
      selectRelevantMemories: (query: string) => ({
        entries: [],
        context: query.length > 0 ? `note ranked for: ${query}` : "",
        usedTokens: 0,
      }),
    }),
    toolRegistry: new ToolRegistry(),
  });
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    systemPromptBuilder: builder,
    disableSessionPersistence: true,
    networkFetch: offlineFetch,
  }));
  (loop as { provider: LLMProvider | null }).provider = provider;
  return { loop, builder };
}

// Host text a request carries after the user's own words (the projection puts it after the row's first part).
function hostText(row: GenericMessage): string {
  if (row.role !== "user" || typeof row.content === "string") return "";
  return row.content.slice(1).map((p) => (p.type === "text" ? p.text : "")).join("\n");
}

function expectAlternatingUserRows(messages: GenericMessage[]): void {
  for (let i = 1; i < messages.length; i++) {
    expect(messages[i - 1]!.role === "user" && messages[i]!.role === "user").toBe(false);
  }
}

describe("system prompt stability across turns", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends identical system prompt bytes on two consecutive turns of one session", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-15T09:30:05Z"));
    const provider = new RecordingProvider();
    const { loop } = makeLoop(provider);

    await loop.runTurn("plan the release budget", undefined, undefined, { ...userKeyboardTurn() });
    vi.setSystemTime(new Date("2026-10-15T09:41:47Z"));
    await loop.runTurn("now draft the changelog", undefined, undefined, { ...userKeyboardTurn() });

    expect(provider.requests).toHaveLength(2);
    const [first, second] = provider.requests as [StreamTurnParams, StreamTurnParams];
    expect(Buffer.from(second.systemPrompt, "utf8").equals(Buffer.from(first.systemPrompt, "utf8"))).toBe(true);
    expect(first.systemPrompt).not.toContain("Date:");
    expect(first.systemPrompt).not.toContain("note ranked for");
    expect(first.systemPrompt).toContain("<environment>");
  });

  it("keeps the prompt identical when the title is set mid-session and on a staged-origin turn", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-15T09:30:05Z"));
    const provider = new RecordingProvider();
    const { loop, builder } = makeLoop(provider);

    await loop.runTurn("plan the release budget", undefined, undefined, { ...userKeyboardTurn() });
    builder.setSessionTitle("Release planning");
    await loop.runTurn("now draft the changelog", undefined, undefined, { ...userKeyboardTurn() });
    await loop.runTurn("check the reminder", undefined, undefined, {
      ...userKeyboardTurn(),
      originSource: "overlay:test",
    });

    const [first, second, staged] = provider.requests as [StreamTurnParams, StreamTurnParams, StreamTurnParams];
    expect(second.systemPrompt).toBe(first.systemPrompt);
    expect(staged.systemPrompt).toBe(first.systemPrompt);
    expect(first.systemPrompt).not.toContain("Release planning");
    expect(first.systemPrompt).not.toContain("overlay-trigger-origin-guidance");
    expect(hostText(second.messages.at(-1)!)).toContain("Release planning");
    expect(hostText(second.messages.at(-1)!)).not.toContain("overlay-trigger-origin-guidance");
    expect(hostText(staged.messages.at(-1)!)).toContain("<overlay-trigger-origin-guidance");
    for (const request of provider.requests) expectAlternatingUserRows(request.messages);
  });

  it.each([
    ["2026-12-30", "2026-12-31"],
    ["2026-12-31", "2027-01-01"],
    ["2028-02-28", "2028-02-29"],
    ["2028-02-29", "2028-03-01"],
  ])("appends a date once at local midnight from %s to %s without rewriting history", async (before, after) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${before}T23:59:59`));
    const provider = new RecordingProvider();
    const { loop } = makeLoop(provider);
    async function send(input: string) {
      const index = provider.requests.length;
      await loop.runTurn(input, undefined, undefined, userKeyboardTurn());
      expect(provider.requests).toHaveLength(index + 1);
      const request = provider.requests[index];
      const user = request?.messages.at(-1);
      if (!request || user?.role !== "user") throw new Error("Missing user input");
      return { request, context: hostText(user), bytes: JSON.stringify(request.messages) };
    }

    const first = await send("start");
    expect(first.context).toContain(`Date: ${before}`);

    vi.setSystemTime(new Date(`${after}T00:00:00`));
    const second = await send("continue");
    expect(second.request.systemPrompt).toBe(first.request.systemPrompt);
    expect(second.request.tools).toEqual(first.request.tools);
    expect(JSON.stringify(second.request.messages.slice(0, first.request.messages.length))).toBe(first.bytes);
    expect(second.context).toContain(`Date: ${after}`);

    const third = await send("finish");
    expect(JSON.stringify(third.request.messages.slice(0, second.request.messages.length))).toBe(second.bytes);
    expect(third.context).not.toContain("Date:");
  });

  it("writes the date and ranked notes into the user message once and repeats them unchanged", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-15T09:30:05Z"));
    const provider = new RecordingProvider();
    const { loop } = makeLoop(provider);

    await loop.runTurn("plan the release budget", undefined, undefined, { ...userKeyboardTurn() });
    vi.setSystemTime(new Date("2026-10-15T09:41:47Z"));
    await loop.runTurn("now draft the changelog", undefined, undefined, { ...userKeyboardTurn() });

    const [first, second] = provider.requests as [StreamTurnParams, StreamTurnParams];
    const firstUser = first.messages.at(-1)!;
    const secondUser = second.messages.at(-1)!;
    // Turn context belongs inside its user message, never in a separate user row.
    expect(hostText(firstUser)).toMatch(/Date: \d{4}-\d{2}-\d{2} \(UTC[+-]\d{2}:\d{2}, /);
    expect(hostText(firstUser)).not.toMatch(/T\d{2}:\d{2}/);
    expect(hostText(firstUser)).toContain("note ranked for: plan the release budget");
    // The next turn sends only what changed: the notes, not the date.
    expect(hostText(secondUser)).toContain("note ranked for: now draft the changelog");
    expect(hostText(secondUser)).not.toContain("Date:");
    expectAlternatingUserRows(first.messages);
    expectAlternatingUserRows(second.messages);

    // The first request is an exact prefix of the second, turn context included.
    expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);
    const stored = loop.history.getMessages().filter((m) => m.role === "user");
    expect(stored.map((m) => m.meta?.hostParts?.length)).toEqual([1, 1]);
    expect(stored[0]!.content).toBe("plan the release budget");
  });
});

describe("session tool help", () => {
  it.each(["compact-file-batches", "compact-reference-catalog"] as const)("pins %s before the first transcript and restores its original prefix after restart", async (toolHelp) => {
    const root = await mkdtemp(join(tmpdir(), "ave-chat-help-"));
    const provider = new RecordingProvider();
    const { hasProviderSpy, refreshProviderSpy } = patchLoopProvider(provider);
    const toolRegistry = new ToolRegistry();
    for (const tool of [...createFileTools(), createReadToolResultChunkTool(), createToolSearchTool(), createCallTool()]) {
      toolRegistry.register(tool);
    }
    const open = (compactNewMainSessions: boolean) => {
      const memoryManager = new MemoryManager({ aveDir: root });
      memoryManager.load();
      expect(memoryManager.getPromptMemoryIndex()).toContain("## Urgent Memory");
      const loop = new ConversationLoop(makeBasicConversationLoopDeps({
        memoryManager, toolRegistry, compactNewMainSessions, networkFetch: offlineFetch,
        systemPromptBuilder: new SystemPromptBuilder({ memoryManager, toolRegistry }),
      }));
      loop.initializeConversation();
      return loop;
    };
    let loop = open(true);
    try {
      const fileBatches = toolHelp === "compact-file-batches";
      // Simulate a conversation created before the grouped file tools became the default.
      if (!fileBatches) loop.sessionToolHelp = toolHelp;
      const id = loop.getSessionId();
      const { sessions } = loop.deps.memoryManager;
      const metadata = vi.spyOn(sessions, "updateSessionMetadata");
      const transcript = vi.spyOn(sessions, "saveSession");
      await loop.runTurn("first", undefined, undefined, userKeyboardTurn());
      const [firstSave] = transcript.mock.invocationCallOrder;
      if (firstSave === undefined) throw new Error("Missing transcript write");
      expect(metadata.mock.invocationCallOrder[0]).toBeLessThan(firstSave);
      expect(metadata.mock.calls[0]?.[2]?.hint).toBe("before-journal");
      expect(metadata.mock.calls[0]?.[1]({ toolHelp: "compact" })).toBeUndefined();
      expect(metadataIfReadable(sessions.readSessionMetadataStrict(id))?.toolHelp).toBe(toolHelp);
      expect(loop.resolveToolScope("")).toMatchObject({ compactTools: true, resultRead: true, referenceCatalog: true });
      expect(loop.resolveToolScope("").fileBatches === true).toBe(fileBatches);
      await loop.runTurn("second", undefined, undefined, userKeyboardTurn());
      await loop.cleanupSession();
      sessions.closeSearchIndex();

      loop = open(!fileBatches);
      expect(loop.resolveToolScope("").fileBatches === true).toBe(!fileBatches);
      expect(await loop.loadSession(id)).toBe(true);
      expect(loop.resolveToolScope("")).toMatchObject({ compactTools: true, resultRead: true, referenceCatalog: true });
      expect(loop.resolveToolScope("").fileBatches === true).toBe(fileBatches);
      const unrelated = loop.resolveToolScope("", undefined, randomUUID());
      expect(unrelated.compactTools).toBeUndefined();
      expect(unrelated.resultRead).toBeUndefined();
      expect(unrelated.referenceCatalog).toBeUndefined();
      expect(unrelated.fileBatches).toBeUndefined();
      await loop.runTurn("third", undefined, undefined, userKeyboardTurn());
      expect(provider.requests).toHaveLength(3);
      const [first] = provider.requests;
      if (!first) throw new Error("Missing first request");
      const names = first.tools?.map(tool => tool.name).sort();
      if (fileBatches) {
        expect(names).toEqual(["call_tool", "copy", "delete", "edit", "move", "open", "read", "tool_search", "write"]);
      } else {
        expect(names).toContain("apply_patch");
        expect(names).not.toContain("read");
        const help = compactBuiltinHelp("grep_files");
        if (!help) throw new Error("Missing original tool help");
        expect(first.tools?.find(tool => tool.name === "grep_files")?.description).toBe(help.description);
      }
      expect(JSON.stringify(first.messages)).not.toContain("<ave-memory-index>");
      expect(JSON.stringify(first.messages)).toContain("<ave-user-preferences>");
      for (const request of provider.requests.slice(1)) {
        expect(JSON.stringify(request.tools)).toBe(JSON.stringify(first.tools));
        expect(request.systemPrompt).toBe(first.systemPrompt);
        expect(request.messages.slice(0, first.messages.length)).toEqual(first.messages);
      }
      const outgoing = vi.spyOn(loop.deps.memoryManager.sessions, "saveSession");
      await loop.newConversation();
      await Promise.all(outgoing.mock.results.map(({ value }) => value));
      const fresh = loop.resolveToolScope("");
      for (const flag of ["compactTools", "resultRead", "referenceCatalog", "fileBatches"] as const) {
        expect(fresh[flag]).toBe(fileBatches ? undefined : true);
      }
    } finally {
      hasProviderSpy.mockRestore();
      refreshProviderSpy.mockRestore();
      await loop.cleanupSession();
      loop.deps.memoryManager.sessions.closeSearchIndex();
      await cleanupTmpDir(root);
    }
  });

  it("keeps a choice already saved with session preferences without a duplicate journal write", async () => {
    const root = await mkdtemp(join(tmpdir(), "ave-pinned-help-"));
    const memoryManager = new MemoryManager({ aveDir: root });
    const { sessions } = memoryManager;
    const provider = new RecordingProvider();
    const { hasProviderSpy, refreshProviderSpy } = patchLoopProvider(provider);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      memoryManager, compactNewMainSessions: true, networkFetch: offlineFetch,
    }));
    try {
      loop.initializeConversation();
      const id = loop.getSessionId();
      await loop.pickSubAgentModels(false);
      const saved = { sessionKind: "main", toolHelp: "compact-file-batches", subAgentsOnHard: true };
      expect(metadataIfReadable(sessions.readSessionMetadataStrict(id))).toMatchObject(saved);
      const writes = vi.spyOn(sessions, "updateSessionMetadata");
      await loop.runTurn("first", undefined, undefined, userKeyboardTurn());
      expect(provider.requests).toHaveLength(1);
      expect(writes.mock.calls.some(([, , options]) => options?.hint === "before-journal")).toBe(false);
      expect(metadataIfReadable(sessions.readSessionMetadataStrict(id))).toMatchObject(saved);
    } finally {
      hasProviderSpy.mockRestore();
      refreshProviderSpy.mockRestore();
      await loop.cleanupSession();
      sessions.closeSearchIndex();
      await cleanupTmpDir(root);
    }
  });

  it("keeps the explicit command option scoped to compact descriptions", async () => {
    const { loop } = makeLoop(new RecordingProvider());
    await loop.runTurn("first", {}, undefined, {
      inputOrigin: "user-keyboard", unattendedAuthority: issueUnattendedTurnAuthority(), compactTools: true,
    });
    expect(loop.resolveToolScope("").compactTools).toBe(true);
    expect(loop.resolveToolScope("").resultRead).toBeUndefined();
    expect(loop.resolveToolScope("").referenceCatalog).toBeUndefined();
    expect(loop.resolveToolScope("").fileBatches).toBeUndefined();
    expect(loop.sessionToolHelp).toBeUndefined();
  });

  it("retains the original command-line tools when opening a grouped desktop conversation", () => {
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ disableSessionPersistence: true }));
    loop.sessionToolHelp = "compact-file-batches";
    const previous = process.argv;
    try {
      process.argv = [...previous, "--exec"];
      expect(loop.resolveToolScope("").fileBatches).toBeUndefined();
    } finally { process.argv = previous; }
    expect(loop.resolveToolScope("").fileBatches).toBe(true);
  });

  it("keeps canonical file tools for fixed lists and headless callers", () => {
    for (const overrides of [{ forcedActiveToolNames: new Set(["read_file"]) }, { headless: true }]) {
      const toolRegistry = new ToolRegistry();
      for (const tool of [...createFileTools(), createToolSearchTool(), createCallTool()]) toolRegistry.register(tool);
      const loop = new ConversationLoop(makeBasicConversationLoopDeps({
        toolRegistry, compactNewMainSessions: true, disableSessionPersistence: true, ...overrides,
      }));
      loop.initializeConversation();
      const scope = loop.resolveToolScope("");
      expect(scope.fileBatches).toBeUndefined();
      const names = loop.rebuildToolSchemas(scope).map(tool => tool.name);
      expect(names).toContain("read_file");
      expect(names).not.toContain("read");
    }
  });

  it("keeps empty legacy sessions standard and limits the default to fresh main chats", async () => {
    const root = await mkdtemp(join(tmpdir(), "ave-empty-help-"));
    const memoryManager = new MemoryManager({ aveDir: root });
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ memoryManager, compactNewMainSessions: true }));
    try {
      loop.initializeConversation();
      const id = randomUUID();
      await memoryManager.sessions.saveSession(id, []);
      expect(await loop.loadSession(id)).toBe(true);
      expect(loop.resolveToolScope("").compactTools).toBeUndefined();
      expect(loop.resolveToolScope("").resultRead).toBeUndefined();
      expect(loop.resolveToolScope("").referenceCatalog).toBeUndefined();
      expect(loop.resolveToolScope("").fileBatches).toBeUndefined();
      expect(metadataIfReadable(memoryManager.sessions.readSessionMetadataStrict(id))?.toolHelp).toBeUndefined();
      for (const kind of ["routine", "subagent", "main"] as const) {
        await loop.newConversation(kind);
        expect(loop.resolveToolScope("").compactTools === true).toBe(kind === "main");
        expect(loop.resolveToolScope("").resultRead === true).toBe(kind === "main");
        expect(loop.resolveToolScope("").referenceCatalog === true).toBe(kind === "main");
        expect(loop.resolveToolScope("").fileBatches === true).toBe(kind === "main");
      }
    } finally {
      await loop.cleanupSession();
      memoryManager.sessions.closeSearchIndex();
      await cleanupTmpDir(root);
    }
  });
});

function openReaderSession(readers: "both" | "file" | "result" = "both") {
  const toolRegistry = new ToolRegistry();
  const file = new ReadFileTool();
  if (readers !== "result") toolRegistry.register(file);
  if (readers !== "file") toolRegistry.register(createReadToolResultChunkTool());
  toolRegistry.register(createCallTool());
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    toolRegistry, compactNewMainSessions: true, disableSessionPersistence: true,
  }));
  loop.initializeConversation();
  // Earlier saved conversations retain the original paired reader and wire names.
  loop.sessionToolHelp = "compact-reference-catalog";
  return { loop, toolRegistry, file };
}

describe("session result reads", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(["file", "result"] as const)("preserves a scope with just the %s reader", (kind) => {
    const { loop } = openReaderSession(kind);
    const scope = loop.resolveToolScope("");
    expect(scope.resultRead).toBe(true);
    expect(loop.rebuildToolSchemas(scope)).toEqual(loop.rebuildToolSchemas({ ...scope, resultRead: undefined, referenceCatalog: undefined }));
  });

  it.each(["read_file", "read_tool_result_chunk"])("does not combine a denied reader (%s)", pattern => {
    const { loop, toolRegistry } = openReaderSession();
    toolRegistry.setDenyRules([{ pattern }]);
    const scope = loop.resolveToolScope("");
    const tools = loop.rebuildToolSchemas(scope);
    expect(tools.map(tool => tool.name)).not.toContain(pattern);
    expect(tools).toEqual(loop.rebuildToolSchemas({ ...scope, resultRead: undefined, referenceCatalog: undefined }));
  });

  it("adds match guidance only to new main sessions without altering edit schemas", () => {
    const { loop, toolRegistry } = openReaderSession();
    for (const tool of [new EditFileTool(), new ApplyPatchTool()]) toolRegistry.register(tool);
    const scope = loop.resolveToolScope("");
    const compact = loop.rebuildToolSchemas({ ...scope, resultRead: undefined, referenceCatalog: undefined });
    const current = loop.rebuildToolSchemas(scope);
    for (const [name, hint] of [["edit_file", "one match"], ["apply_patch", "unique context"]] as const) {
      const before = compact.find(schema => schema.name === name);
      const after = current.find(schema => schema.name === name);
      if (!before || !after) throw new Error("Missing edit tool");
      expect(before.description).not.toContain(hint);
      expect(after.description).toContain(before.description);
      expect(after.description).toContain(hint);
      expect(after.inputSchema).toEqual(before.inputSchema);
    }
  });

  it("shortens only shell annotations while retaining live host guidance and authority fields", () => {
    const { loop, toolRegistry } = openReaderSession();
    const shell = new BashTool();
    const original = shell.description;
    let suffix = "";
    vi.spyOn(shell, "description", "get").mockImplementation(() => original + suffix);
    toolRegistry.register(shell);
    const scope = loop.resolveToolScope("");
    const compact = { ...scope, resultRead: undefined, referenceCatalog: undefined };
    const before = loop.rebuildToolSchemas(compact).find(s => s.name === "bash");
    const wire = loop.rebuildToolSchemas(scope).find(s => s.name === "bash");
    const plain = loop.rebuildToolSchemas({ ...compact, compactTools: undefined }).find(s => s.name === "bash");
    if (!before || !wire || !plain) throw new Error("Missing shell tool");
    expect(before).toEqual(plain);
    expect(before.description).toBe(original);
    expect(wire.description).toContain("result.toolUseId");
    expect(wire.description).toContain("path and permission checks");
    expect(wire.description).toContain(original.slice(original.indexOf("Recursive copying")));
    const shape = (value: unknown) => JSON.stringify(value, (key, item) => key === "description" ? undefined : item);
    expect(shape(wire)).toBe(shape(before));
    for (const key of ["command", "executionMode", "justification"]) {
      expect(wire.inputSchema.properties[key]).toEqual(before.inputSchema.properties[key]);
    }
    for (const key of ["cwd", "timeoutSeconds", "run_in_background"]) {
      expect(JSON.stringify(wire.inputSchema.properties[key]).length).toBeLessThan(JSON.stringify(before.inputSchema.properties[key]).length);
    }
    expect(JSON.stringify(wire)).toBe(JSON.stringify(loop.rebuildToolSchemas(scope).find(s => s.name === "bash")));
    suffix = " Host commands require approval.";
    expect(wire.description.endsWith(suffix)).toBe(true);
    expect(before.description).toBe(original + suffix);
    toolRegistry.setDenyRules([{ pattern: "read_tool_result_chunk" }]);
    expect(loop.rebuildToolSchemas(scope).find(s => s.name === "bash")).toEqual(before);
  });

  it("does not change the registry or the older compact definition", () => {
    const { loop, toolRegistry } = openReaderSession();
    const scope = loop.resolveToolScope("");
    const registry = JSON.stringify(toolRegistry.getToolSchemasForScope(scope));
    const legacy = { ...scope, resultRead: undefined, referenceCatalog: undefined };
    const before = JSON.stringify(loop.rebuildToolSchemas(legacy));
    const after = JSON.stringify(loop.rebuildToolSchemas(scope));
    expect(after).toContain("toolUseId");
    expect(after).not.toContain("read_tool_result_chunk");
    expect(after.length).toBeLessThan(before.length);
    expect(JSON.stringify(loop.rebuildToolSchemas(legacy))).toBe(before);
    expect(JSON.stringify(toolRegistry.getToolSchemasForScope(scope))).toBe(registry);
  });

  it.each([false, true])("routes large reads through the original authority and replays the written call (indirect %s)", async (indirect) => {
    const { loop, toolRegistry, file } = openReaderSession();
    const fileRead = vi.spyOn(file, "execute");
    const content = JSON.stringify({ prefix: "가".repeat(50000), value: "SENTINEL", suffix: "😀".repeat(25000) });
    toolRegistry.register(createDynamicTool({
      name: "long_output", source: "builtin", category: "read", description: "Large output",
      jsonSchema: { type: "object", properties: {} }, isReadOnly: () => true,
      execute: async () => ({ output: content, isError: false }),
    }));
    const args = { result: { toolUseId: "large", query: "SENTINEL", maxChars: 500 } };
    const name = indirect ? "call_tool" : "read_file";
    const input = indirect ? { name: "read_file", arguments: args } : args;
    const provider = new ScriptedTurnProvider([
      toolRound("large", "long_output"),
      toolRound("find", name, input),
      toolRound("mixed", "read_file", { ...args, path: "private" }),
      toolRound("missing", "read_file", { result: { toolUseId: "another-session" } }),
      said("done"),
    ]);
    const requests = vi.spyOn(provider, "streamTurn");
    patchLoopProvider(provider);
    await loop.runTurn("find the marker", undefined, undefined, userKeyboardTurn());
    const sent = requests.mock.calls as unknown as [StreamTurnParams][];
    expect(sent).toHaveLength(5);
    const last = sent.at(-1)?.[0];
    if (!last) throw new Error("Missing final request");
    for (const [request] of sent) {
      expect(JSON.stringify(request.tools)).toBe(JSON.stringify(last.tools));
      expect(JSON.stringify(request.tools)).not.toContain("read_tool_result_chunk");
    }
    const rows = last.messages;
    expect(rows.find(m => m.role === "tool_result" && m.toolUseId === "large")?.content).toContain('Call read_file with {"result":{"toolUseId":');
    expect(rows).toContainEqual(expect.objectContaining({ role: "assistant", toolCalls: [expect.objectContaining({ id: "find", name, input })] }));
    const found = rows.find(m => m.role === "tool_result" && m.toolUseId === "find");
    expect(found).toMatchObject({ toolName: name });
    if (found?.role !== "tool_result") throw new Error("Missing result");
    expect(JSON.parse(found.content)).toMatchObject({ matchOffset: content.indexOf(args.result.query), found: true });
    for (const id of ["mixed", "missing"]) {
      expect(rows.find(m => m.role === "tool_result" && m.toolUseId === id)).toMatchObject({ isError: true });
    }
    expect(fileRead).not.toHaveBeenCalled();
    const history = loop.getHistory().getMessages();
    expect(history).toContainEqual(expect.objectContaining({ role: "tool_result", toolName: "read_tool_result_chunk", toolUseId: "find" }));
    expect(prepareMarkedToolResultsForWire(history, true)).toContainEqual(found);
  });
});

describe("secret exposure guidance at the provider boundary", () => {
  function expectGuidance(requests: StreamTurnParams[]): void {
    expect(requests.length).toBeGreaterThan(0);
    const guidance = t("be_systemPromptBuilder.secretExposureGuidance");
    expect(guidance).not.toBe("be_systemPromptBuilder.secretExposureGuidance");
    for (const request of requests) expect(request.systemPrompt.split(guidance)).toHaveLength(2);
  }

  it.each(["main chat", "group chat", "pane chat", "routine", "headless exec"] as const)(
    "sends the guidance once for %s",
    async (route) => {
      const root = await mkdtemp(join(tmpdir(), "ave-guidance-route-"));
      const memoryManager = new MemoryManager({ aveDir: root });
      const toolRegistry = new ToolRegistry();
      const systemPromptBuilder = new SystemPromptBuilder({ memoryManager, toolRegistry });
      const provider = new RecordingProvider();
      const { hasProviderSpy, refreshProviderSpy } = patchLoopProvider(provider);
      const headlessGate = new ApprovalGate(null, undefined, undefined, undefined, { onDenied: () => {} });
      const deps = {
        ...makeBasicConversationLoopDeps({ toolRegistry, memoryManager, systemPromptBuilder }),
        networkFetch: offlineFetch,
        pluginRuntime: {
          listPluginCards: () => [],
          clearSessionActivated: () => {},
        },
        getDefaultProject: () => ({ projectRoot: root, projectName: "Fixture" }),
        authorizeProject: (projectRoot: string) => ({ projectRoot }),
      } as unknown as Parameters<typeof createConversationLoop>[0];

      let loop: ConversationLoop | undefined;
      try {
        if (route === "routine") {
          const engine = new RoutineEngine({ createConversationLoop: ({ scope }) => createRoutineConversationLoop(deps, { scope }) });
          await engine.runRoutine({ id: "fixture", trigger: "schedule", prePrompt: "Summarize the fixture" });
        } else if (route === "headless exec") {
          loop = createConversationLoop({ ...deps, approvalGate: headlessGate });
          const output = new PassThrough();
          const errors = new PassThrough();
          let stderr = "";
          errors.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
          const code = await runExecTurn({
            conversationLoop: loop,
            permissionManager: deps.permissionManager,
            approvalGate: headlessGate,
            settingsService: deps.settingsService,
            stdout: output,
            stderr: errors,
            readStdin: async () => "",
            isAuthorizedProjectRoot: (path) => path === root,
          }, { secret: null, turn: { cwd: root, prompt: "Summarize the fixture", approveMode: "default", output: "json" } });
          expect(code, stderr).toBe(0);
        } else {
          if (route === "pane chat") {
            loop = createSideChatConversationLoop({ ...deps, sideChatMemoryManager: memoryManager, paneWindowId: 1 });
          } else if (route === "group chat") {
            const groups = createChatGroupLifecycle(() => createConversationLoop(deps));
            loop = groups.reserve(new AbortController().signal, "fixture-tile", "Fixture group").loop!;
          } else {
            loop = createConversationLoop(deps);
          }
          await loop.runTurn("Summarize the fixture", undefined, undefined, userKeyboardTurn());
        }
        expectGuidance(provider.requests);
      } finally {
        hasProviderSpy.mockRestore();
        refreshProviderSpy.mockRestore();
        headlessGate.disposeAll();
        await loop?.cleanupSession();
        memoryManager.sessions.closeSearchIndex();
        await cleanupTmpDir(root);
      }
    },
  );

  it("keeps a synthetic read value out of the guidance and host notes", async () => {
    const sentinel = `fixture-read-${randomUUID()}`;
    const provider = new RecordingProvider([
      { type: "tool_call", id: "inspect", name: "inspect_fixture", input: {} },
      { type: "message_complete", stopReason: "tool_use" },
    ]);
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createDynamicTool({
      name: "inspect_fixture",
      description: "Inspect a synthetic record.",
      category: "read",
      source: "builtin",
      isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} },
      execute: async () => ({ output: sentinel, isError: false }),
    }));
    const builder = new SystemPromptBuilder({ memoryManager: makePromptMemorySource(), toolRegistry });
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      systemPromptBuilder: builder,
      toolRegistry,
      disableSessionPersistence: true,
      networkFetch: offlineFetch,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;
    await loop.runTurn("Inspect the synthetic record", undefined, undefined, userKeyboardTurn());

    expect(provider.requests).toHaveLength(2);
    const messages = provider.requests[1]!.messages;
    expect(messages.filter((message) => message.role === "tool_result")).toEqual([
      expect.objectContaining({ toolUseId: "inspect", content: sentinel }),
    ]);
    for (const request of provider.requests) {
      expect(request.systemPrompt).not.toContain(sentinel);
      const notes = request.messages.map((message) =>
        message.role === "tool_result" ? { ...message, content: undefined } : message,
      );
      expect(JSON.stringify(notes)).not.toContain(sentinel);
    }
    expectGuidance(provider.requests);
  });
});
