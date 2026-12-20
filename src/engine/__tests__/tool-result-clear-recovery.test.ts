// The real loop lookup behind both item-7 paths: read_file's "unchanged" pointer and read_tool_result_chunk. A cleared
// result stops backing the pointer, and its text stays recoverable live and after the session is saved and resumed.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { configureHostResources } from "../../main/host-resources.js";
import { ToolRegistry } from "../../tools/registry.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import type { GenericMessage, LLMProvider, StreamEvent } from "../llm/types.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { orphanReadPointerText } from "../wire-serialize.js";

import { ConversationLoop } from "../conversation-loop.js";
import { SessionRepository } from "../../memory/session-repository.js";
import { ReadFileTool } from "../../tools/file-tools.js";
import { createReadToolResultChunkTool, TOOL_RESULT_CHUNK_READER_METADATA_KEY } from "../../tools/tool-result-chunk.js";
import { disposeSessionFileReads } from "../../tools/file-read-state.js";
import { withholdReplayedThinkingAfter } from "../auto-compact.js";
import { prepareMarkedToolResultsForWire } from "../wire-serialize.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { makeConversationLoopDeps, makeConversationLoopMemoryManager } from "./conversation-loop-test-helpers.js";

const SESSION_ID = "5d2a7c4e-8b1f-4e6a-9c3d-2f0e1b4a6c8d";
const TEXT = Array.from({ length: 60 }, (_, index) => `export const value${index} = ${index};\n`).join("");

let dir: string;

function makeLoop(repository: SessionRepository): ConversationLoop {
  return new ConversationLoop(makeConversationLoopDeps({
    memoryManager: { ...makeConversationLoopMemoryManager(), sessions: repository } as never,
  }));
}

function toolCtx(loop: ConversationLoop, toolUseId: string) {
  return {
    cwd: dir,
    extraAllowedDirectories: [] as string[],
    metadata: {
      sessionId: loop.sessionId,
      toolUseId,
      [TOOL_RESULT_CHUNK_READER_METADATA_KEY]: (id: string) => loop.readToolResultForChunk(id),
    },
  };
}

async function readFile(loop: ConversationLoop, toolUseId: string) {
  loop.history.append({ role: "assistant", content: "", toolCalls: [{ id: toolUseId, name: "read_file", input: { path: "module.ts" } }] });
  const result = await new ReadFileTool().execute({ path: "module.ts" }, toolCtx(loop, toolUseId));
  expect(result.isError).toBe(false);
  loop.history.appendToolResult({ role: "tool_result", toolUseId, toolName: "read_file", content: result.output });
  return result;
}

async function chunk(loop: ConversationLoop, toolUseId: string): Promise<string> {
  const result = await createReadToolResultChunkTool().execute({ toolUseId, offset: 0, maxChars: 5_000 }, toolCtx(loop, "toolu_chunk"));
  expect(result.isError).toBe(false);
  return result.output;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ave-clear-recovery-"));
  writeFileSync(join(dir, "module.ts"), TEXT);
});

afterEach(async () => {
  disposeSessionFileReads(SESSION_ID);
  await cleanupTmpDir(dir);
});

describe("cleared tool results through the loop's own lookup", () => {
  it("backs the read pointer only while the earlier result is sent in full, and stays readable after a resume", async () => {
    const repository = new SessionRepository({ aveDir: dir });
    const loop = makeLoop(repository);
    await loop.resetAndResume(SESSION_ID);
    loop.history.append({ role: "user", content: "read the module" });

    const first = await readFile(loop, "toolu_first");
    expect(first.output).toContain("value59");
    const second = await readFile(loop, "toolu_second");
    expect(second.metadata).toMatchObject({ unchangedSince: "toolu_first" });

    // The turn-boundary clear marks the earlier result; the pointer no longer holds, so the text goes out again.
    const row = loop.history.getMessages().find((message) => message.role === "tool_result" && message.toolUseId === "toolu_first");
    if (!row) throw new Error("missing first result");
    loop.history.updateRowMeta(row, { compactedAt: "2026-12-21T00:00:00.000Z" });
    const third = await readFile(loop, "toolu_third");
    expect(third.metadata?.unchangedSince).toBeUndefined();
    expect(third.output).toContain("value59");

    // The cleared text is recoverable live ...
    expect(await chunk(loop, "toolu_first")).toContain("value59");

    // ... and after the session is saved and read back by a new loop.
    await repository.saveSession(loop.sessionId, loop.history.getMessages());
    const resumed = makeLoop(repository);
    await resumed.resetAndResume(loop.sessionId);
    const reloaded = resumed.history.getMessages().find((message) => message.role === "tool_result" && message.toolUseId === "toolu_first");
    expect(reloaded?.content).toContain('toolUseId="toolu_first"');
    expect(await chunk(resumed, "toolu_first")).toContain("value59");
  });

  it("keeps withholding replayed thinking after a resume", async () => {
    const repository = new SessionRepository({ aveDir: dir });
    const loop = makeLoop(repository);
    await loop.resetAndResume(SESSION_ID);
    loop.history.append({ role: "user", content: "read the module" });
    await readFile(loop, "toolu_first");
    loop.history.append({ role: "assistant", content: "read it", thinkingBlocks: [{ thinking: "about the module", signature: "sig" }] });
    const changed = loop.history.getMessages().find((message) => message.role === "tool_result");
    if (!changed) throw new Error("missing result");
    loop.history.updateRowMeta(changed, { compactedAt: "2026-12-21T00:00:00.000Z" });
    expect(withholdReplayedThinkingAfter(loop.history, changed)).toBe(1);

    await repository.saveSession(loop.sessionId, loop.history.getMessages());
    const resumed = makeLoop(repository);
    await resumed.resetAndResume(loop.sessionId);
    const answer = resumed.history.getMessages().find((message) => message.role === "assistant" && message.content === "read it");
    expect(answer?.meta?.replayedThinkingWithheld).toBe(true);
    const wire = prepareMarkedToolResultsForWire(resumed.history.getMessages());
    expect(wire.some((row) => row.role === "assistant" && (row.thinkingBlocks?.length ?? 0) > 0)).toBe(false);
  });
});

describe("read_file pointers through the real query and execution paths", () => {
  beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
  afterEach(() => vi.unstubAllEnvs());

  it("marks the re-read row with the result it points at, and sends a summarized-away pointer as such", async () => {
    vi.stubEnv("AVE_HOME", join(dir, "state"));
    const file = join(dir, "module.ts");
    const registry = new ToolRegistry();
    registry.register(new ReadFileTool());
    const rounds: StreamEvent[][] = [
      [{ type: "tool_call", id: "toolu_read_one", name: "read_file", input: { path: file } }, { type: "message_complete", stopReason: "tool_use" }],
      [{ type: "tool_call", id: "toolu_read_two", name: "read_file", input: { path: file } }, { type: "message_complete", stopReason: "tool_use" }],
      [{ type: "text_delta", text: "Read." }, { type: "message_complete", stopReason: "end_turn" }],
    ];
    let index = 0;
    const provider: LLMProvider = { vendor: "openai", async *streamTurn() { yield* rounds[index++] ?? []; } };
    const loop = new ConversationLoop(makeConversationLoopDeps({
      memoryManager: new MemoryManager({ aveDir: join(dir, "state") }), toolRegistry: registry,
      getDefaultProject: () => ({ projectRoot: dir, projectName: "pointer workspace" }),
    }));
    (loop as unknown as { provider: LLMProvider }).provider = provider;
    await loop.runTurn("Read the module twice.", undefined, undefined, { ...userKeyboardTurn() });
    const rows = loop.getHistory().getMessages();
    const result = (id: string) => rows.find((row): row is Extract<GenericMessage, { role: "tool_result" }> => row.role === "tool_result" && row.toolUseId === id);
    expect(result("toolu_read_one")?.meta?.readPointerTo).toBeUndefined();
    expect(result("toolu_read_two")?.meta?.readPointerTo).toBe("toolu_read_one");
    expect(result("toolu_read_two")?.content).toContain("toolu_read_one");

    // While the earlier result is sent in full the pointer goes out as written; once it is gone (summarized away by
    // compaction), the pointer says so instead of sending the model to missing content.
    const pointer = result("toolu_read_two");
    if (!pointer) throw new Error("missing pointer row");
    const sent = (messages: GenericMessage[]) => prepareMarkedToolResultsForWire(messages)
      .find((row) => row.role === "tool_result" && row.toolUseId === "toolu_read_two")?.content;
    expect(sent(rows)).toBe(pointer.content);
    expect(sent(rows.filter((row) => row !== result("toolu_read_one")))).toBe(orphanReadPointerText("toolu_read_one"));
    disposeSessionFileReads(loop.getSessionId());
  });
});
