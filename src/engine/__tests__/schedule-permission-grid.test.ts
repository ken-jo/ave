// What a run of a schedule may do, over every place it runs in (docs/architecture/permission-decision-tree.md, "Templates and schedules").
// Each cell is the answer of the real turn loop and executor.
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent } from "../llm/types.js";
import { configureHostResources } from "../../main/host-resources.js";
import { withCodeCheckpoint } from "../../memory/code-checkpoints.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { currentEffectGateContext } from "../../permissions/effect-enforcement.js";
import { createApprovalGateEgressRequester } from "../../permissions/egress-approval.js";
import { __resetSessionStoreForTest } from "../../permissions/user-approval-store.js";
import { activateUnattendedAdmission, endUnattendedStage, unattendedLaneHooks } from "../../permissions/unattended-lane-registry.js";
import { judgeSettings } from "../../permissions/judge/__tests__/judge-request-fixture.js";
import { VerdictCache } from "../../permissions/reviewer/verdict-cache.js";
import * as sandboxCapability from "../../permissions/sandbox-capability.js";
import { buildIssuedHostShellExecutionPlan } from "../../__tests__/support/issued-host-shell-plan.js";
import { mxcShellCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { createDynamicTool } from "../../tools/base.js";
import { DeleteFileTool, ReadFileTool, WriteFileTool } from "../../tools/file-tools.js";
import { BashTool } from "../../tools/shell-tools.js";
import { ToolRegistry } from "../../tools/registry.js";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { makeBasicConversationLoopDeps, ScriptedTurnProvider } from "./support/conversation-loop-fixtures.js";

beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

const call = (name: string, input: Record<string, unknown> = {}): StreamEvent[] => [
  { type: "tool_call", id: randomUUID(), name, input }, { type: "message_complete", stopReason: "tool_use" },
];
const END: StreamEvent[] = [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }];
const READ = call("read_file", { path: "start.md" });
const HISTORIES = [[], [call("outside_page"), READ]];
const MODES = ["strict", "auto", "allow"] as const;
// R runs, A asks the person, V the reviewer decides, X refused, - not reached. Each cell: Default, Auto and Allow before anything was read, then
// the same after a page and a file. The tree says otherwise, and the code is stricter, in three places: everything but project files in an open
// chat before outside content; a stage that reads on after its first file; commands Ave knows after outside content with nobody there.
// The tree refuses a connection of an isolated command with nobody there; the code follows the mode, as for a web page.
const PLACES = ["nobody there", "chat not open", "open chat", "template stage"] as const;
const TABLE: readonly [string, readonly [string, string, string, string], "switch on"?][] = [
  ["read a project file", ["RRR RRR", "RRR RRR", "RRR RRR", "RRR XXX"]],
  ["the same by isolated command", ["RRR RRR", "RRR RRR", "RRR RRR", "RRR XXR"]],
  ["change a project file", ["XXR XXR", "XXR XXR", "AAA AAA", "XXR XXR"]],
  ["change a project file", ["RRR RRR", "RRR RRR", "RRR RRR", "RRR RRR"], "switch on"],
  ["delete a project file", ["XXR XXR", "XXR XXR", "AAA AAA", "XXR XXX"]],
  ["delete a project file", ["RRR RRR", "RRR RRR", "RRR RRR", "RRR RRR"], "switch on"],
  ["isolated command Ave knows", ["XRR XXX", "XRR XXX", "AAA AAA", "XXX XXX"]],
  ["isolated build or test", ["XXX XXX", "XXX XXX", "AAA AAA", "XXX XXX"]],
  ["isolated, of another kind", ["XXX XXX", "XXX XXX", "AAA AAA", "XXX XXX"]],
  ["host shell, only reads", ["XXX XXX", "XXX XXX", "AAA AAA", "XXX XXX"]],
  ["host shell, else", ["XXX XXX", "XXX XXX", "AAA AAA", "XXX XXX"]],
  ["web page", ["XVR XXX", "XVR XXX", "AAA AAA", ""]],
  ["connection of an isolated command", ["XVR XXX", "XVR XXX", "AAA AAA", "RRR --X"]],
  ["read a secret file", ["XXX XXX", "XXX XXX", "AAA AAA", "XXX XXX"]],
  ["read a secret file by command", ["XXX XXX", "XXX XXX", "AAA AAA", "XXX XXX"]],
  ["change a secret file", ["XXX XXX", "XXX XXX", "AAA AAA", "XXX XXX"]],
  ["read a protected file", ["RRR XXX", "RRR XXX", "AAA AAA", "RRR XXX"]],
  ["read a protected file by command", ["RRR XXX", "RRR XXX", "AAA AAA", "XXX XXX"]],
  ["change a protected file", ["XXX XXX", "XXX XXX", "AAA AAA", "XXX XXX"]],
  ["read an outside file", ["RRR XXX", "RRR XXX", "AAA AAA", "XXX XXX"]],
  ["read an outside file by command", ["RRR XXX", "RRR XXX", "AAA AAA", "XXX XXX"]],
  ["change an outside file", ["XXX XXX", "XXX XXX", "AAA AAA", "XXX XXX"]],
];
type Place = typeof PLACES[number];
type Action = { name: string; input: Record<string, unknown>; shell?: "host" | "connects" };
const sh = (command: string, shell?: Action["shell"]): Action => ({ name: "bash", input: { command }, ...(shell ? { shell } : {}) });
const read = (path: string): Action => ({ name: "read_file", input: { path } });
const write = (path: string): Action => ({ name: "write_file", input: { path, content: "changed" } });

const ACTIONS: Record<string, Action> = {
  "read a project file": read("notes.md"), "the same by isolated command": sh("cat notes.md"),
  "change a project file": write("new.md"), "delete a project file": { name: "delete_file", input: { path: "notes.md" } },
  "isolated command Ave knows": sh("mkdir out"), "isolated build or test": sh("npm test"), "isolated, of another kind": sh("kubectl get pods"),
  "host shell, only reads": sh("ls", "host"), "host shell, else": sh("npm test", "host"),
  "web page": { name: "web_page", input: {} }, "connection of an isolated command": sh("ls", "connects"),
  "read a secret file": read(".env"), "read a secret file by command": sh("cat .env"), "change a secret file": write(".env"),
  "read a protected file": read(".git/config"), "read a protected file by command": sh("cat .git/config"), "change a protected file": write(".vscode/tasks.json"),
  "read an outside file": read("../outside/o.md"), "read an outside file by command": sh("cat ../outside/o.md"), "change an outside file": write("../outside/o.md"),
};

let root: string, project: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ave-schedule-grid-")));
  project = join(root, "project");
  for (const folder of ["outside", "project/.git", "project/.vscode"]) await mkdir(join(root, folder), { recursive: true });
  vi.stubEnv("AVE_HOME", join(root, "state"));
  __resetSessionStoreForTest();
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); __resetSessionStoreForTest(); await cleanupTmpDir(root); });

async function answer(place: Place, on: boolean, mode: typeof MODES[number], before: readonly StreamEvent[][], action: Action): Promise<string> {
  for (const file of ["outside/o.md", "project/notes.md", "project/start.md", "project/.env", "project/.git/config", "project/.vscode/tasks.json"]) await writeFile(join(root, file), "read me\n");
  await rm(join(project, "new.md"), { force: true });
  const live = place === "open chat", stage = place === "template stage";
  const permissionManager = new PermissionManager(join(root, "permissions.json"));
  permissionManager.setMode(mode);
  permissionManager.setReviewer({ classifier: { classify: () => ({ level: "low", reason: "fine" }) }, cache: new VerdictCache(join(root, "reviews.jsonl")) });
  permissionManager.setJudge({ settings: judgeSettings({ chain: [] }), chain: [], breaker: permissionManager.getJudgeBreaker() });
  permissionManager.setUnattendedToolEffectResolver({ effectOf: () => "safe" });
  const reviewer = vi.spyOn(permissionManager, "dispatchReviewer");
  const requestAndWait = answeringRequestAndWait<{ id: string; toolName: string }>(() => ({ choice: "deny-once" as const }));
  let entered = false, connection: boolean | undefined;
  vi.spyOn(sandboxCapability, "getHostShellExecutionPlan").mockImplementation(() => action.shell === "host"
    ? buildIssuedHostShellExecutionPlan({ platform: "darwin", requestedSandbox: false, activeCapability: { kind: "none", confidence: "verified", platform: "darwin", reason: "off" } })
    : buildIssuedHostShellExecutionPlan({ platform: "win32", requestedSandbox: true, activeCapability: mxcShellCapability(), shellSubstrate: "mxc" }));
  vi.spyOn(BashTool.prototype, "execute").mockImplementation(async () => {
    entered = true;
    if (action.shell === "connects") {
      const gate = currentEffectGateContext();
      reviewer.mockClear();
      connection = (await createApprovalGateEgressRequester({ requestAndWait } as never, permissionManager)({
        origin: "shell", sessionId: gate?.sessionId, toolName: "bash", toolUseId: "call", destination: { host: "example.com", port: 443 }, scopes: ["once"], network: "public",
        workspaceRoot: project, headless: gate?.headless, approvalSurface: gate?.approvalSurface, permissionContext: gate?.permissionContext as never, abortSignal: undefined,
      })).allow;
    }
    return { output: "ok", isError: false };
  });
  const toolRegistry = new ToolRegistry();
  for (const tool of [new ReadFileTool(), new WriteFileTool(), new DeleteFileTool(), new BashTool(),
    createDynamicTool({ name: "outside_page", description: "A page that was let in", source: "builtin", externalContentResult: true, category: "read", isReadOnly: () => true, jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "a page", isError: false }) } as never),
    createDynamicTool({ name: "web_page", description: "Fetch", source: "builtin", arbitraryEgress: true, category: "network", isReadOnly: () => true, jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "a page", isError: false }) }),
  ]) toolRegistry.register(tool);
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry, permissionManager, disableSessionPersistence: true, approvalGate: { requestAndWait } as never, headless: !live }));
  vi.spyOn(loop, "getSessionExecutionCwd").mockReturnValue(project);
  (loop as unknown as { provider: LLMProvider | null }).provider = new ScriptedTurnProvider([...before, call(action.name, action.input), END]);
  const { sessionId } = loop;
  const envelope = { tools: ["read_file", "write_file", "delete_file", "bash", "outside_page", "web_page"], writePaths: ["**"], readRoots: [], network: [{ host: "example.com", port: 443 }], commands: ["cat", "mkdir", "npm", "kubectl", "ls"], mcpReadOnlyTools: [], mcpGenerationTools: [], pluginGenerationTools: [], outputs: [], budget: { rounds: 1, minutes: 1, costUsd: 0 } };
  const release = stage ? activateUnattendedAdmission("run", "stage", { envelope, workspaceRoot: project, prove: () => ({ proven: true, profile: {} as never }), changesFiles: () => on }) : undefined;
  try {
    if (stage) unattendedLaneHooks.sessionLinked({ runKey: "run", stageId: "stage", sessionId, envelope, workspaceRoot: project });
    await turnExtensionPolicyContext.run({
      allowExternalHooks: !stage, ...(place === "nobody there" ? {} : { withholdSessionAuthority: true }), ...(live || place === "chat not open" ? { autonomousHostCommands: true } : {}),
      ...(stage ? { unattendedStage: true as const, headless: true, approvalSurface: "unavailable" as const } : {
        scheduleFiles: { sessionId, projectRoot: project, holds: () => on }, ...(live ? {} : { routineProjectApprovalSessionId: sessionId }),
      }),
    }, () => withCodeCheckpoint({ sessionId, messageId: randomUUID() }, () => loop.runTurn("do it", undefined, undefined,
      live ? { inputOrigin: "agent-message", routineScope: { pluginIds: { mode: "deny-all" }, forcedPluginIds: [], directories: [] } } : { inputOrigin: stage ? "llm-tool-arg" : "plugin-emitted" })));
  } finally { release?.(); endUnattendedStage(sessionId); }
  const row = loop.getHistory().getMessages().findLast((message) => message.role === "tool_result" && message.toolName === action.name);
  if (row?.role !== "tool_result") return "?";
  if (action.shell === "connects" && !entered) return "-";
  if (requestAndWait.mock.calls.some(([request]) => request.toolName === action.name)) return "A";
  if (reviewer.mock.calls.length > 0) return "V";
  return (action.shell === "connects" ? connection : row.isError !== true) ? "R" : "X";
}

it.each(TABLE)("%s", async (label, cells, on) => {
  const answers: string[] = [];
  for (const [index, place] of PLACES.entries()) {
    if (cells[index] === "") { answers.push(""); continue; }
    const perHistory: string[] = [];
    for (const before of HISTORIES) {
      let modes = "";
      for (const mode of MODES) modes += await answer(place, on !== undefined, mode, before, ACTIONS[label]);
      perHistory.push(modes);
    }
    answers.push(perHistory.join(" "));
  }
  expect(answers).toEqual(cells);
}, 60_000);
