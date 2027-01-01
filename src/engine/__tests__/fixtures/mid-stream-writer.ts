// Kill-test child: argv <aveDir> <sessionId> <toolRounds> <mode>.
// Reports stream snapshots only after persistence; tool-hang mode waits inside a tool.
// mark-held: the running turn's mark never reaches the disk. rows-held: the last read's rows never do. In both the next
// request goes out. change-after-reads: the rows of the reads are slow, and then a tool that changes something runs.
import "../../../__tests__/vitest-model-catalog.js";
import { setTimeout as delay } from "node:timers/promises";
import { ConversationLoop } from "../../conversation-loop.js";
import { userKeyboardTurn } from "../../../__tests__/support/user-keyboard-turn.js";
import type { LLMProvider, StreamEvent, StreamTurnParams } from "../../llm/types.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { createDynamicTool } from "../../../tools/base.js";
import { join } from "node:path";
import { PermissionManager } from "../../../permissions/permission-manager.js";
import { MemoryManager } from "../../../memory/memory-manager.js";
import { fakeLlmSettings } from "../../../shared/__tests__/fake-llm-settings.js";
import { configureHostResources } from "../../../main/host-resources.js";

// This child stands in for the app process, which composes its host before any session runs.
configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });

const [aveDir, sessionId, toolRoundsArg, mode] = process.argv.slice(2);
const toolRounds = Number(toolRoundsArg);
if (!aveDir || !sessionId || !Number.isInteger(toolRounds) || !["stream", "tool-hang", "mark-held", "rows-held", "change-after-reads"].includes(mode ?? "")) {
  throw new Error("usage: mid-stream-writer <aveDir> <sessionId> <toolRounds> <stream|tool-hang|mark-held|rows-held|change-after-reads>");
}

let appends = 0;
let appended = 0;
const reads = mode === "rows-held" || mode === "change-after-reads";
// A reader of names: what a file says would make the calls after it ask, and nobody can answer here.
function toolFor(round: number): string {
  const last = round === toolRounds - 1;
  if (last && mode === "tool-hang") return "hang_tool";
  return last && mode === "change-after-reads" ? "change_tool" : reads ? "glob_files" : "work_tool";
}

class KillTestProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  private round = 0;

  async *streamTurn(_params: StreamTurnParams): AsyncIterable<StreamEvent> {
    const round = this.round++;
    // Nothing waits for the rows of a read, so the test does: all but the held ones are on disk.
    while (mode === "rows-held" && appended < Math.min(round, toolRounds - 1)) await delay(5);
    process.stdout.write(`ROUND ${round}\n`);
    if (round < toolRounds) {
      yield { type: "text_delta", text: `round ${round} text` };
      if (round === toolRounds - 1 && mode === "tool-hang") {
        yield { type: "tool_call", id: "batch-completed", name: "work_tool", input: { round } };
      }
      yield { type: "tool_call", id: `call-${round}`, name: toolFor(round), input: { round } };
      yield { type: "message_complete", stopReason: "tool_use" };
      return;
    }
    for (let chunk = 0; ; chunk += 1) {
      yield { type: "text_delta", text: `chunk-${chunk} ` };
      process.stdout.write(`STREAMED ${chunk}\n`);
      await delay(25);
    }
  }
}

const toolRegistry = new ToolRegistry();
for (const name of ["work_tool", "glob_files"]) toolRegistry.register(createDynamicTool({
  name,
  description: "returns immediately",
  source: "builtin",
  category: "read",
  isReadOnly: () => true,
  jsonSchema: { type: "object", properties: { round: { type: "number" } } },
  execute: async (input) => ({ output: `work output ${JSON.stringify(input)}`, isError: false }),
}));
for (const name of ["hang_tool", "change_tool"]) toolRegistry.register(createDynamicTool({
  name,
  description: "never returns",
  source: "builtin",
  category: "read",
  isReadOnly: () => true,
  jsonSchema: { type: "object", properties: {} },
  execute: async () => {
    process.stdout.write("TOOL_RUNNING\n");
    await new Promise<never>(() => undefined);
    return { output: "unreachable", isError: false };
  },
}));

const memoryManager = new MemoryManager({ aveDir });
// Announce only persisted chunk snapshots so the parent can kill without guessing a delay.
const writeTurnPartial = memoryManager.sessions.writeTurnPartial.bind(memoryManager.sessions);
memoryManager.sessions.writeTurnPartial = async (...args) => {
  await writeTurnPartial(...args);
  if (args[2]?.content.startsWith("chunk-")) process.stdout.write("CHUNK_SNAPSHOT_SAVED\n");
};

const beginTurnJournal = memoryManager.sessions.beginTurnJournal.bind(memoryManager.sessions);
memoryManager.sessions.beginTurnJournal = (...args) => mode === "mark-held" ? new Promise<never>(() => undefined) : beginTurnJournal(...args);
const appendSessionProgress = memoryManager.sessions.appendSessionProgress.bind(memoryManager.sessions);
memoryManager.sessions.appendSessionProgress = async (...args) => {
  appends += 1;
  if (mode === "rows-held" && appends === toolRounds) return new Promise<never>(() => undefined);
  if (mode === "change-after-reads") await delay(150);
  const done = await appendSessionProgress(...args);
  appended += 1;
  return done;
};

const loop = new ConversationLoop({
  settingsService: { get: () => fakeLlmSettings(), getSecret: () => "test-key" },
  systemPromptBuilder: { build: () => "system" },
  toolRegistry,
  permissionManager: new PermissionManager(join(aveDir, "permissions.json")),
  memoryManager,
} as unknown as ConstructorParameters<typeof ConversationLoop>[0]);
(loop as unknown as { provider: LLMProvider | null }).provider = new KillTestProvider();
loop.replaceSessionIdentity(sessionId);

await loop.runTurn("kill test question", undefined, undefined, userKeyboardTurn());
process.stdout.write("TURN_ENDED\n");
