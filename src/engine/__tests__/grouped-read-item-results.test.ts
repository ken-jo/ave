// A grouped `read` gives each item its own result: a wrong argument, a missing file or a refusal is reported at its place and the others run.
// The real loop and executor decide; each item keeps its own permission.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { withCodeCheckpoint } from "../../memory/code-checkpoints.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { createFileTools } from "../../tools/file-tools.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createReadToolResultChunkTool } from "../../tools/tool-result-chunk.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { GenericMessage, LLMProvider, StreamEvent, StreamTurnParams } from "../llm/types.js";
import { prepareMarkedToolResultsForWire } from "../wire-serialize.js";
import { makeBasicConversationLoopDeps, ScriptedTurnProvider, toolCallRound } from "./support/conversation-loop-fixtures.js";

type Item = Record<string, unknown>;
const END: StreamEvent[] = [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }];
const A = { mode: "file", path: "a.md" }, B = { mode: "file", path: "b.md" };
let root: string, project: string;
const cards: string[] = [];
const requestAndWait = answeringRequestAndWait<{ id: string; toolName: string; args?: unknown }>((request) => {
  cards.push(`${request.toolName} ${JSON.stringify(request.args)}`);
  return { choice: "deny-once" as const };
});

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ave-grouped-read-")));
  project = join(root, "project");
  await mkdir(project);
  for (const name of ["a.md", "b.md", ".env"]) await writeFile(join(project, name), `text of ${name}\n`);
  vi.stubEnv("AVE_HOME", join(root, "state"));
  cards.length = 0;
});
afterEach(async () => { vi.unstubAllEnvs(); await cleanupTmpDir(root); });

/** Sends one grouped call and returns the call and the reply as the model sees them next. */
async function group(name: string, items: readonly unknown[]) {
  const toolRegistry = new ToolRegistry();
  for (const tool of [...createFileTools(), createReadToolResultChunkTool()]) toolRegistry.register(tool);
  const permissionManager = new PermissionManager(join(root, "permissions.json"));
  permissionManager.setMode("strict");
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    toolRegistry, permissionManager, disableSessionPersistence: true, approvalGate: { requestAndWait } as never,
  }));
  loop.sessionToolHelp = "compact-file-batches";
  vi.spyOn(loop, "getSessionExecutionCwd").mockReturnValue(project);
  let sent: readonly GenericMessage[] = [];
  const provider = new ScriptedTurnProvider([toolCallRound(name, { items }), END]);
  const stream = provider.streamTurn.bind(provider);
  Object.assign(provider, { streamTurn: (params: StreamTurnParams) => { sent = params.messages; return stream(); } });
  (loop as unknown as { provider: LLMProvider | null }).provider = provider;
  await withCodeCheckpoint({ sessionId: loop.sessionId, messageId: randomUUID() }, () => loop.runTurn("read them", undefined, undefined, userKeyboardTurn()));
  const wire = prepareMarkedToolResultsForWire([...sent]);
  const call = wire.flatMap((row) => row.role === "assistant" ? row.toolCalls ?? [] : []);
  const reply = wire.filter((row) => row.role === "tool_result");
  expect(call).toHaveLength(1);
  expect(reply).toHaveLength(1);
  // The model gets back the call exactly as it wrote it.
  expect(JSON.stringify(call[0]?.input)).toBe(JSON.stringify({ items }));
  const text = String(reply[0]?.content);
  return { text, results: text.startsWith('{"items"') ? (JSON.parse(text) as { items: { index: number; ok: boolean; content: string }[] }).items : undefined };
}

it.each<[string, Item, RegExp]>([
  ["a search without a pattern", { mode: "grep", path: "." }, /^items\[1\]: .*pattern/],
  ["a search with an option of another mode", { mode: "grep", pattern: "text", depth: 2 }, /^items\[1\]: /],
  ["a mode that does not exist", { mode: "find", path: "." }, /^items\[1\]: .*mode/],
  ["no mode", { path: "a.md" }, /^items\[1\]: .*mode/],
  ["a document window out of range", { mode: "document", path: "a.md", selection: { kind: "sheet", rowCount: 100, columnCount: 20 } }, /^items\[1\]: .*500 cells/],
  ["a selection that is no object", { mode: "document", path: "a.md", selection: "page 1" }, /^items\[1\]: /],
  ["a file that is missing", { mode: "file", path: "missing.md" }, /missing\.md/],
])("reads the files beside %s", async (_name, bad, message) => {
  const { results, text } = await group("read", [A, bad, B]);
  expect(results?.map(({ index, ok }) => [index, ok]), text).toEqual([[0, true], [1, false], [2, true]]);
  expect(results?.[0]?.content).toContain("text of a.md");
  expect(results?.[1]?.content).toMatch(message);
  expect(results?.[2]?.content).toContain("text of b.md");
  expect(cards).toEqual([]);
});

it("asks for the same item as without the wrong one, and a refusal stays with it", async () => {
  const secret = { mode: "file", path: ".env" };
  const alone = await group("read", [A, secret, B]);
  const shown = [...cards];
  expect(shown).toHaveLength(1);
  expect(shown[0]).toContain(".env");
  cards.length = 0;
  const { results } = await group("read", [A, secret, { mode: "grep" }, B]);
  expect(cards).toEqual(shown);
  expect(alone.results?.map(({ ok }) => ok)).toEqual([true, false, true]);
  expect(results?.map(({ ok }) => ok)).toEqual([true, false, false, true]);
  expect(results?.[1]?.content).not.toContain("text of .env");
});

it("reports every item when all of them are wrong, and refuses a call that is no list of items", async () => {
  const { results } = await group("read", [{ mode: "grep" }, { mode: "file" }]);
  expect(results?.map(({ ok, content }) => [ok, content.slice(0, 9)])).toEqual([[false, "items[0]:"], [false, "items[1]:"]]);
  for (const items of [[A, "b.md"], [A, null], []]) expect((await group("read", items)).results).toBeUndefined();
});

it.each<[string, Item, Item]>([
  ["write", { path: "new.md", content: "x" }, { path: "other.md" }],
  ["delete", { path: "a.md" }, { path: "b.md", all: true }],
  ["copy", { sourcePath: "a.md", destinationPath: "c.md" }, { sourcePath: "b.md" }],
])("%s still changes nothing when one item is wrong", async (name, good, bad) => {
  expect((await group(name, [good, bad])).text).toMatch(/^items\[1\]: /);
  expect(cards).toEqual([]);
});
