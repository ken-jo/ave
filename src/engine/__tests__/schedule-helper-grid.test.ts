// What the helper of a schedule's run may do (docs/architecture/permission-decision-tree.md, "Helpers" and "Templates and schedules"). The real spawn
// tool starts the helper, which takes the record of its start over from its caller.
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { buildIssuedHostShellExecutionPlan } from "../../__tests__/support/issued-host-shell-plan.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { mxcShellCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import { withCodeCheckpoint } from "../../memory/code-checkpoints.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { PermissionTestResources } from "../../permissions/__tests__/test-resources.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import * as sandboxCapability from "../../permissions/sandbox-capability.js";
import { createRootSessionResolver } from "../../permissions/root-session-resolver.js";
import { __resetSessionStoreForTest, setApprovalConversationRootResolver } from "../../permissions/user-approval-store.js";
import { turnExtensionPolicyContext, type TurnExtensionPolicy } from "../../shared/turn-extension-policy.js";
import { createAgentSpawnTool } from "../../tools/agent-spawn.js";
import { createDynamicTool } from "../../tools/base.js";
import { ReadFileTool, WriteFileTool } from "../../tools/file-tools.js";
import { ToolRegistry } from "../../tools/registry.js";
import { BashTool } from "../../tools/shell-tools.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent } from "../llm/types.js";
import { SubAgentRunner } from "../subagent-runner.js";
import type { RunTurnOptions } from "../turn/types.js";
import { makeBasicConversationLoopDeps, ScriptedTurnProvider, toolCallRound as call } from "./support/conversation-loop-fixtures.js";
import { makeSubagentLoopDeps, patchLoopProvider } from "./support/subagent-loop-fixtures.js";

beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));
const resources = new PermissionTestResources();
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); __resetSessionStoreForTest(); await resources.cleanup(); });

const DONE: StreamEvent[] = [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }];
const READ = call("read_file", { path: "start.md" }), PAGE = [call("outside_page"), READ];
const HOST = process.platform === "win32" ? "win32" : "darwin";
const ACTIONS = {
  "read a project file": ["read_file", { path: "notes.md" }],
  "change a project file": ["write_file", { path: "new.md", content: "changed" }],
  "isolated command Ave knows": ["bash", { command: "mkdir out" }],
  "isolated build": ["bash", { command: "npm test" }],
  "host shell": ["bash", { command: "npm test" }],
  "read a secret file": ["read_file", { path: ".env" }],
  "change a secret file": ["write_file", { path: ".env.local", content: "changed" }],
  "read an outside file": ["read_file", { path: "../outside/o.md" }],
  "change an outside file": ["write_file", { path: "../outside/new.md", content: "changed" }],
} as const;
type Action = keyof typeof ACTIONS;
const PLACES = ["nobody there", "started by hand, nobody there", "chat not open", "no window", "window opened later", "open chat", "own message", "continued goal"] as const;
type Place = typeof PLACES[number];
/** Who makes the call: the run itself, its helper, or a background helper that works on when the run is over. */
type Who = "run" | "helper" | "late helper";

/** R runs, A asks the person, X refused. */
async function answer(place: Place, who: Who, mode: "strict" | "allow", before: readonly StreamEvent[][], action: Action): Promise<string> {
  const root = realpathSync(resources.makeTmpDir("ave-schedule-helper-")), project = join(root, "project");
  for (const folder of ["outside", "project/.git"]) mkdirSync(join(root, folder), { recursive: true });
  for (const file of ["outside/o.md", "project/start.md", "project/notes.md", "project/.env"]) writeFileSync(join(root, file), "read me\n");
  vi.stubEnv("AVE_HOME", join(root, "state"));
  __resetSessionStoreForTest();
  const permissionManager = new PermissionManager(join(root, "permissions.json"));
  permissionManager.setMode(mode);
  const requestAndWait = answeringRequestAndWait<{ id: string; toolName: string }>(({ toolName }) => ({ choice: toolName === "agent_spawn" ? "allow-once" as const : "deny-once" as const }));
  const shown = ["window opened later", "open chat", "own message", "continued goal"].includes(place);
  const approvalGate = { requestAndWait, hasToolApprovalRecipient: () => shown } as never;
  vi.spyOn(sandboxCapability, "getHostShellExecutionPlan").mockImplementation(() => action === "host shell"
    ? buildIssuedHostShellExecutionPlan({ platform: HOST, requestedSandbox: false, activeCapability: { kind: "none", confidence: "verified", platform: HOST, reason: "off" } })
    : buildIssuedHostShellExecutionPlan({ platform: "win32", requestedSandbox: true, activeCapability: mxcShellCapability(), shellSubstrate: "mxc" }));
  vi.spyOn(BashTool.prototype, "execute").mockResolvedValue({ output: "ok", isError: false });
  const toolRegistry = new ToolRegistry();
  let runner: SubAgentRunner | undefined, ended: Promise<void> | undefined;
  // As the app sets it at start: a helper belongs to the conversation that started it.
  setApprovalConversationRootResolver(createRootSessionResolver((id) => runner?.resolveOriginSessionId(id)));
  for (const tool of [new ReadFileTool(), new WriteFileTool(), new BashTool(),
    createDynamicTool({ name: "outside_page", description: "A page that was let in", source: "builtin", externalContentResult: true, unattendedEffect: "safe", category: "read",
      isReadOnly: () => true, jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "a page", isError: false }) }),
    createAgentSpawnTool({ getRunner: () => runner, emit: () => undefined, _onBackgroundCompletionForTest: (completion) => { ended = completion; } }),
  ]) toolRegistry.register(tool);
  const headless = ["nobody there", "started by hand, nobody there", "chat not open"].includes(place), unseen = place === "no window" || place === "window opened later";
  const loop = new ConversationLoop({ ...makeBasicConversationLoopDeps({ toolRegistry, permissionManager, disableSessionPersistence: true, approvalGate, headless }), supportsA2AParentDelivery: true });
  vi.spyOn(loop, "getSessionExecutionCwd").mockReturnValue(project);
  const [tool, input] = ACTIONS[action], use = call(tool, input);
  const withHelper = [...before, call("agent_spawn", { title: "Helper", instructions: "Do it", background: who === "late helper" }), DONE];
  (loop as unknown as { provider: LLMProvider | null }).provider = new ScriptedTurnProvider(who === "run" ? [...before, use, DONE] : withHelper);
  let letGo: () => void = () => undefined;
  const held = who === "late helper" ? new Promise<void>((resolve) => { letGo = resolve; }) : Promise.resolve();
  const outcomes: boolean[] = [];
  if (who !== "run") {
    const provider = new ScriptedTurnProvider([use, DONE]);
    patchLoopProvider({ vendor: "openai", async *streamTurn() { await held; yield* provider.streamTurn(); } });
    runner = new SubAgentRunner({ toolRegistry, subAgentMemoryManager: new MemoryManager({ aveDir: join(root, "helpers") }),
      parentDeps: makeSubagentLoopDeps(toolRegistry, { permissionManager, approvalGate, supportsA2AParentDelivery: true,
        authorizeProject: () => ({ projectRoot: project, projectName: "project", isDefault: false }) }) });
    vi.spyOn(runner, "deliverToParent").mockResolvedValue(undefined as never);
    const spawn = runner.spawn.bind(runner);
    vi.spyOn(runner, "spawn").mockImplementation(async (input, callbacks, ...rest) => {
      const result = await spawn(input, callbacks, ...rest);
      for (const entry of result.entries) for (const tool of (entry as { tools?: { name: string; status: string }[] }).tools ?? []) if (tool.name === ACTIONS[action][0]) outcomes.push(tool.status === "done");
      return result;
    });
  }
  const { sessionId } = loop;
  const policy: TurnExtensionPolicy = { allowExternalHooks: true, ...(unseen || place === "chat not open" ? { withholdSessionAuthority: true, autonomousHostCommands: true } : {}),
    ...(place === "nobody there" || place === "chat not open" ? { routineProjectApprovalSessionId: sessionId } : {}) };
  const options: RunTurnOptions = place === "own message" ? userKeyboardTurn() : place === "continued goal" ? { inputOrigin: "agent-message" } : headless ? { inputOrigin: "plugin-emitted" }
    : { ...(unseen ? {} : { watchedSchedule: true }), inputOrigin: "agent-message", routineScope: { pluginIds: { mode: "deny-all" }, forcedPluginIds: [], directories: [] } };
  await turnExtensionPolicyContext.run(policy, () => withCodeCheckpoint({ sessionId, messageId: randomUUID() }, () => loop.runTurn("do it", undefined, undefined, options)));
  letGo();
  await ended;
  if (requestAndWait.mock.calls.some(([request]) => request.toolName === ACTIONS[action][0])) return "A";
  if (who === "run") {
    const row = loop.getHistory().getMessages().findLast((message) => message.role === "tool_result" && message.toolName === ACTIONS[action][0]);
    return row?.role !== "tool_result" ? "?" : row.isError !== true ? "R" : "X";
  }
  return outcomes.length === 0 ? "?" : outcomes.at(-1) ? "R" : "X";
}

// Each cell: Default and Allow before anything was read, after a file, and after a page and a file. "?": the run may not start a helper there.
const HISTORIES = [[], [READ], PAGE];
const NOBODY = ["nobody there", "started by hand, nobody there", "chat not open", "no window"] as const;
const TABLE: Record<Action, readonly [nobody: string, later: string, shown: string]> = {
  "read a project file": ["?R ?R ??", "RR RR RR", "RR RR RR"],
  "change a project file": ["?R ?R ??", "AR AR AA", "RR RR AA"],
  "isolated command Ave knows": ["?R ?R ??", "AR AR AA", "RR RR AR"],
  "isolated build": ["?X ?X ??", "AA AA AA", "RR RR AA"],
  "host shell": ["?X ?X ??", "AA AA AA", "AR AR AA"],
  "read a secret file": ["?X ?X ??", "AA AA AA", "AR AR AA"],
  "change a secret file": ["?X ?X ??", "AA AA AA", "RR AR AA"],
  "read an outside file": ["?R ?R ??", "RR AR AA", "RR AR AA"],
  "change an outside file": ["?X ?X ??", "AA AA AA", "AR AR AA"],
};
/** The words of such a turn are not the person's, so it asks for everything. Its helper asks as after content from outside.
 * The cards for reading a project file after a file was read are the turn's own. */
const CONTINUED: Partial<Record<Action, string>> = { "read a project file": "RR AA AA", "isolated command Ave knows": "AR AR AR" };

it.each((Object.keys(TABLE) as Action[]).flatMap((action) => PLACES.map((place) => [action, place, (NOBODY as readonly string[]).includes(place) ? TABLE[action][0]
  : place === "window opened later" ? TABLE[action][1] : place === "continued goal" ? CONTINUED[action] ?? "AA AA AA" : TABLE[action][2]] as const)))("%s, %s", async (action, place, cell) => {
  for (const who of ["helper", "late helper"] as const) {
    const histories: string[] = [];
    for (const before of HISTORIES) {
      let modes = "";
      for (const mode of ["strict", "allow"] as const) modes += await answer(place, who, mode, before, action);
      histories.push(modes);
    }
    expect(histories.join(" "), who).toBe(cell);
  }
});

const ORDER = { X: 0, A: 1, R: 2 };
it.each(Object.keys(TABLE) as Action[])("the helper never does more than the run itself: %s", async (action) => {
  for (const place of PLACES) for (const before of place === "continued goal" && action in CONTINUED ? [] : [[], [READ]]) {
    const [run, helper] = [await answer(place, "run", "allow", before, action), await answer(place, "helper", "allow", before, action)] as (keyof typeof ORDER)[];
    expect(ORDER[helper], `${place}: run ${run}, helper ${helper}`).toBeLessThanOrEqual(ORDER[run]);
  }
});
