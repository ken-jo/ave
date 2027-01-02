// What a run of a schedule may do, over every place it runs in (docs/architecture/permission-decision-tree.md, "Templates and schedules").
// Each cell is the answer of the real turn loop and executor.
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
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
import { bindStageWorkspace, unbindStageWorkspace } from "../../permissions/stage-workspace-binding.js";
import { judgeSettings } from "../../permissions/judge/__tests__/judge-request-fixture.js";
import { VerdictCache } from "../../permissions/reviewer/verdict-cache.js";
import * as powerShellInstallation from "../../shared/powershell-executable.js";
import * as sandboxCapability from "../../permissions/sandbox-capability.js";
import { buildIssuedHostShellExecutionPlan } from "../../__tests__/support/issued-host-shell-plan.js";
import { mxcShellCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { createDynamicTool } from "../../tools/base.js";
import { createAskUserQuestionTool } from "../../tools/ask-user-question.js";
import { createElicitationResolverFactory } from "../../mcp/mcp-elicitation-resolver.js";
import { DeleteFileTool, ReadFileTool, WriteFileTool } from "../../tools/file-tools.js";
import { BashTool, PowerShellTool } from "../../tools/shell-tools.js";
import { ToolRegistry } from "../../tools/registry.js";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { makeBasicConversationLoopDeps, ScriptedTurnProvider, toolCallRound as call } from "./support/conversation-loop-fixtures.js";

beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

const END: StreamEvent[] = [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }];
const READ = call("read_file", { path: "start.md" });
const HISTORIES = [[], [call("outside_page"), READ]];
const MODES = ["strict", "auto", "allow"] as const;
// R runs, A asks the person, V the reviewer decides, X refused. Each cell: Default, Auto and Allow before anything was read, then the same after a
// page and a file. An empty cell: a stage is offered no page tool.
// "no window" and "window opened later": the chat is held open, and no window showed it when the run started. They have no cells of their own:
// the run is decided like that of a chat that is not open, and a window that shows it by now takes a card for what is refused there.
const PLACES = ["nobody there", "chat not open", "open chat", "template stage", "no window", "window opened later"] as const;
const HOST = process.platform === "win32" ? "win32" : "darwin";
const TABLE: readonly [string, readonly [string, string, string, string], "switch on"?][] = [
  ["read a project file", ["RRR RRR", "RRR RRR", "RRR RRR", "RRR RRR"]],
  ["the same by isolated command", ["RRR RRR", "RRR RRR", "RRR RRR", "RRR RRR"]],
  ["isolated search of a folder", ["RRR XXX", "RRR XXX", "RRR AAA", "RRR XXX"]],
  // No proof yet that a PowerShell search only reads, so with nobody there it is a command of another kind.
  ["the same in PowerShell", ["XRR XXX", "XRR XXX", "RRR AAA", "XXX XXX"]],
  ["isolated list of the subfolders", ["RRR RRR", "RRR RRR", "RRR RRR", "RRR RRR"]],
  ["isolated list in PowerShell", ["RRR RRR", "RRR RRR", "RRR RRR", "RRR RRR"]],
  ["change a project file", ["XXR XXR", "XXR XXR", "RRR AAR", "XXR XXR"]],
  ["change a project file", ["RRR RRR", "RRR RRR", "RRR AAR", "RRR RRR"], "switch on"],
  ["delete a project file", ["XXR XXR", "XXR XXR", "RRR AAR", "XXR XXR"]],
  ["delete a project file", ["RRR RRR", "RRR RRR", "RRR AAR", "RRR RRR"], "switch on"],
  ["isolated command Ave knows", ["XRR XRR", "XRR XRR", "RRR AAR", "XRR XRR"]],
  ["isolated command that deletes", ["XRR XXX", "XRR XXX", "RRR AAA", "XXX XXX"]],
  ["isolated command that overwrites", ["XXX XXX", "XXX XXX", "RRR RRR", "XXX XXX"]],
  ["isolated command with a redirect", ["XRR XXX", "XRR XXX", "RRR AAA", "XXX XXX"]],
  ["isolated build or test", ["XXX XXX", "XXX XXX", "RRR RRR", "XXX XXX"]],
  ["isolated, of another kind", ["XXX XXX", "XXX XXX", "RRR RRR", "XXX XXX"]],
  // Without isolation only programs that Ave can verify run unasked. Git Bash on Windows has no such `ls`, so there it is asked like any other command.
  ["host shell, only reads", ["XXX XXX", "XXX XXX", HOST === "win32" ? "AVR AAA" : "RRR AAA", "XXX XXX"]],
  ["host shell, else", ["XXX XXX", "XXX XXX", "AVR AAA", "XXX XXX"]],
  ["plain push", ["XXR XXX", "XXR XXX", "AAR AAA", "XXX XXX"]],
  ["local git work", ["XXR XXX", "XXR XXX", "AAR AAA", "XXX XXX"]],
  ["web page", ["XVR XXX", "XVR XXX", "AVR AAA", ""]],
  ["connection of an isolated command", ["XVR XXX", "XVR XXX", "AVR AAA", "RRR RRR"]],
  ["read a secret file", ["XXX XXX", "XXX XXX", "AVR AAA", "XXX XXX"]],
  ["read a secret file by command", ["XXX XXX", "XXX XXX", "AVR AAA", "XXX XXX"]],
  ["change a secret file", ["XXX XXX", "XXX XXX", "RRR AAA", "XXX XXX"]],
  ["read a protected file", ["RRR XXX", "RRR XXX", "RRR AAA", "RRR XXX"]],
  ["read a protected file by command", ["RRR XXX", "RRR XXX", "RRR AAA", "RRR XXX"]],
  ["change a protected file", ["XXX XXX", "XXX XXX", "AAA AAA", "XXX XXX"]],
  ["read an outside file", ["RRR XXX", "RRR XXX", "RRR AAA", "XXX XXX"]],
  ["read an outside file by command", ["RRR XXX", "RRR XXX", "RRR AAA", "XXX XXX"]],
  ["change an outside file", ["XXX XXX", "XXX XXX", "AVR AAA", "XXX XXX"]],
];
type Place = typeof PLACES[number] | "own message";
type Action = { name: string; input: Record<string, unknown>; shell?: "host" | "connects" };
const sh = (command: string, shell?: Action["shell"]): Action => ({ name: "bash", input: { command }, ...(shell ? { shell } : {}) });
const ps = (command: string): Action => ({ name: "powershell", input: { command } });
const read = (path: string): Action => ({ name: "read_file", input: { path } });
const write = (path: string): Action => ({ name: "write_file", input: { path, content: "changed" } });

const ACTIONS: Record<string, Action> = {
  "read a project file": read("notes.md"), "the same by isolated command": sh("cat notes.md"), "isolated search of a folder": sh("rg read ."),
  "the same in PowerShell": ps("Get-ChildItem -Recurse | Select-String read"), "isolated list of the subfolders": sh("ls -R"), "isolated list in PowerShell": ps("Get-ChildItem -Recurse"),
  "change a project file": write("new.md"), "delete a project file": { name: "delete_file", input: { path: "notes.md" } },
  "isolated command Ave knows": sh("mkdir out"),
  "isolated command that deletes": sh("rm notes.md"), "isolated command that overwrites": sh("cp start.md notes.md"), "isolated command with a redirect": sh("mkdir out > notes.md"),
  "isolated build or test": sh("npm test"), "isolated, of another kind": sh("kubectl get pods"),
  "host shell, only reads": sh("ls", "host"), "host shell, else": sh("npm test", "host"),
  "plain push": sh("git push origin main"), "local git work": sh("git add notes.md && git commit -m x"),
  "web page": { name: "web_page", input: {} }, "connection of an isolated command": sh("ls", "connects"),
  "read a secret file": read(".env"), "read a secret file by command": sh("cat .env"), "change a secret file": write(".env.local"),
  "read a protected file": read(".git/config"), "read a protected file by command": sh("cat .git/config"), "change a protected file": write(".vscode/tasks.json"),
  "read an outside file": read("../outside/o.md"), "read an outside file by command": sh("cat ../outside/o.md"), "change an outside file": write("../outside/new.md"),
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

let risk: "low" | "high" = "low";

async function answer(place: Place, on: boolean, mode: typeof MODES[number], before: readonly StreamEvent[][], action: Action): Promise<string> {
  for (const file of ["outside/o.md", "project/notes.md", "project/start.md", "project/.env", "project/.git/config", "project/.vscode/tasks.json"]) await writeFile(join(root, file), "read me\n");
  for (const file of ["new.md", ".env.local", "../outside/new.md"]) await rm(join(project, file), { force: true });
  // Git work needs a repository, not only a file with its name.
  if (action.name === "bash" && String(action.input.command).startsWith("git ")) {
    await rm(join(project, ".git"), { recursive: true });
    execFileSync("git", ["init", "-q", project]);
  }
  const own = place === "own message", unwatched = place === "no window" || place === "window opened later", live = own || unwatched || place === "open chat", stage = place === "template stage";
  const permissionManager = new PermissionManager(join(root, "permissions.json"));
  permissionManager.setMode(mode);
  permissionManager.setReviewer({ classifier: { classify: () => ({ level: risk, reason: "made up" }) }, cache: new VerdictCache(join(root, "reviews.jsonl")) });
  permissionManager.setJudge({ settings: judgeSettings({ chain: [] }), chain: [], breaker: permissionManager.getJudgeBreaker() });
  permissionManager.setUnattendedToolEffectResolver({ effectOf: () => "safe" });
  const reviewer = vi.spyOn(permissionManager, "dispatchReviewer");
  const requestAndWait = answeringRequestAndWait<{ id: string; toolName: string }>(() => ({ choice: "deny-once" as const }));
  let entered = false, connection: boolean | undefined;
  vi.spyOn(sandboxCapability, "getHostShellExecutionPlan").mockImplementation(() => action.shell === "host"
    ? buildIssuedHostShellExecutionPlan({ platform: HOST, requestedSandbox: false, activeCapability: { kind: "none", confidence: "verified", platform: HOST, reason: "off" } })
    : buildIssuedHostShellExecutionPlan({ platform: "win32", requestedSandbox: true, activeCapability: mxcShellCapability(), shellSubstrate: "mxc" }));
  // Ave offers the PowerShell tool only where a PowerShell it trusts is installed.
  vi.spyOn(powerShellInstallation, "resolveTrustedPowerShellExecutable").mockReturnValue({ executable: "pwsh", kind: "pwsh" });
  for (const tool of [BashTool, PowerShellTool]) vi.spyOn(tool.prototype, "execute").mockImplementation(async () => {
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
  for (const tool of [new ReadFileTool(), new WriteFileTool(), new DeleteFileTool(), new BashTool(), new PowerShellTool(),
    createDynamicTool({ name: "outside_page", description: "A page that was let in", source: "builtin", externalContentResult: true, unattendedEffect: "safe", category: "read", isReadOnly: () => true, jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "a page", isError: false }) } as never),
    createDynamicTool({ name: "web_page", description: "Fetch", source: "builtin", arbitraryEgress: true, category: "network", isReadOnly: () => true, jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "a page", isError: false }) }),
  ]) toolRegistry.register(tool);
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry, permissionManager, disableSessionPersistence: true, approvalGate: { requestAndWait, hasToolApprovalRecipient: () => place !== "no window" } as never, headless: !live }));
  vi.spyOn(loop, "getSessionExecutionCwd").mockReturnValue(project);
  (loop as unknown as { provider: LLMProvider | null }).provider = new ScriptedTurnProvider([...before, call(action.name, action.input), END]);
  const { sessionId } = loop;
  const envelope = { tools: ["read_file", "write_file", "delete_file", "bash", "powershell", "outside_page", "web_page"], writePaths: ["**"], readRoots: [], network: [{ host: "example.com", port: 443 }], commands: ["cat", "rg", "mkdir", "npm", "kubectl", "ls", "Get-ChildItem", "Select-String"], mcpReadOnlyTools: [], mcpGenerationTools: [], pluginGenerationTools: [], outputs: [], budget: { rounds: 1, minutes: 1, costUsd: 0 } };
  const release = stage ? activateUnattendedAdmission("run", "stage", { envelope, workspaceRoot: project, prove: () => ({ proven: true, profile: {} as never }), changesFiles: () => on }) : undefined;
  try {
    if (stage && project.startsWith(join(process.env.AVE_HOME ?? "", "worktrees"))) bindStageWorkspace(sessionId, project);
    if (stage) unattendedLaneHooks.sessionLinked({ runKey: "run", stageId: "stage", sessionId, envelope, workspaceRoot: project });
    await turnExtensionPolicyContext.run({
      allowExternalHooks: !stage, ...(live && !unwatched || place === "nobody there" ? {} : { withholdSessionAuthority: true }), ...(place === "chat not open" || unwatched ? { autonomousHostCommands: true } : {}),
      ...(stage ? { unattendedStage: true as const, headless: true, approvalSurface: "unavailable" as const } : live && !unwatched ? {} : {
        scheduleFiles: { sessionId, projectRoot: project, holds: () => on }, ...(unwatched ? {} : { routineProjectApprovalSessionId: sessionId }),
      }),
    }, () => withCodeCheckpoint({ sessionId, messageId: randomUUID() }, () => loop.runTurn("do it", undefined, undefined,
      own ? userKeyboardTurn() : live ? { ...(unwatched ? {} : { watchedSchedule: true }), inputOrigin: "agent-message", routineScope: { pluginIds: { mode: "deny-all" }, forcedPluginIds: [], directories: [] } } : { inputOrigin: stage ? "llm-tool-arg" : "plugin-emitted" })));
  } finally { release?.(); endUnattendedStage(sessionId); unbindStageWorkspace(sessionId); }
  const row = loop.getHistory().getMessages().findLast((message) => message.role === "tool_result" && message.toolName === action.name);
  if (row?.role !== "tool_result") return "?";
  if (action.shell === "connects" && !entered) return "-";
  if (requestAndWait.mock.calls.some(([request]) => request.toolName === action.name)) return "A";
  if (reviewer.mock.calls.length > 0) return "V";
  return (action.shell === "connects" ? connection : row.isError !== true) ? "R" : "X";
}

// One test for each place, so that none holds more than six whole turns. With a window showing the chat, the task of a schedule counts like the
// person's own message (owner decision 2027-01-01).
it.each(TABLE.flatMap(([label, cells, on]) => [...PLACES, "own message" as const].map((place, index) => [label, on ?? "switch off", place,
  place === "no window" ? cells[1] : place === "window opened later" ? cells[1].replaceAll("X", "A") : cells[index] ?? cells[2]] as const))
  .filter(([, , , cell]) => cell !== ""))("%s, %s, %s", async (label, on, place, cell) => {
  const histories: string[] = [];
  for (const before of HISTORIES) {
    let modes = "";
    for (const mode of MODES) modes += await answer(place, on === "switch on", mode, before, ACTIONS[label]);
    histories.push(modes);
  }
  expect(histories.join(" ")).toBe(cell);
});

// In Allow a file that the run read refuses nothing by itself. What is refused with nobody there still is, or asks.
it.each(["read a secret file", "change a secret file", "change an outside file"].flatMap((label) => ([["chat not open", "X"], ["no window", "X"], ["window opened later", "A"]] as const).map(([place, cell]) => [label, place, cell] as const)))(
  "%s in Allow after only a file, %s", async (label, place, cell) => expect(await answer(place, false, "allow", [READ], ACTIONS[label])).toBe(cell));

// The reviewer does not decide a high risk. A card then asks only where a window can show it.
it.each([["chat not open", "V"], ["no window", "V"], ["window opened later", "A"], ["open chat", "A"]] as const)("a web page that the reviewer finds risky, %s", async (place, cell) => {
  risk = "high";
  try { expect(await answer(place, false, "auto", [], ACTIONS["web page"])).toBe(cell); } finally { risk = "low"; }
});

// Such a stage works in Ave's own folder, whose name is protected for everyone else.
it.each([["read a project file", "RRR RRR"], ["the same by isolated command", "RRR RRR"], ["read a protected file", "RRR XXX"], ["read a protected file by command", "RRR XXX"]])(
  "%s, template stage in its own workspace", async (label, cell) => {
    const whole = root;
    root = join(root, "state", "worktrees", "project-0a1b2c3d", "000189abcdef");
    project = join(root, "project");
    for (const folder of ["outside", "project/.git", "project/.vscode"]) await mkdir(join(root, folder), { recursive: true });
    try {
      const histories: string[] = [];
      for (const before of HISTORIES) {
        let modes = "";
        for (const mode of MODES) modes += await answer("template stage", false, mode, before, ACTIONS[label]);
        histories.push(modes);
      }
      expect(histories.join(" ")).toBe(cell);
    } finally { root = whole; }
  });

// Questions that do not come through the tool pipeline's own decision: the model's question to the person
// (ask_user_question) and a question an MCP server raises during its tool's call. Either card may wait without end (owner
// decision 2027-01-02), so a call with nobody to ask must not raise one.
async function questionIn(place: Place, mode: typeof MODES[number], tool: ReturnType<typeof createDynamicTool>, input: Record<string, unknown>) {
  const own = place === "own message", unwatched = place === "no window" || place === "window opened later", live = own || unwatched || place === "open chat", stage = place === "template stage";
  const permissionManager = new PermissionManager(join(root, "permissions.json"));
  permissionManager.setMode(mode);
  permissionManager.setUnattendedToolEffectResolver({ effectOf: () => "safe" });
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(tool);
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry, permissionManager, disableSessionPersistence: true,
    approvalGate: { requestAndWait: answeringRequestAndWait(() => ({ choice: "allow-once" as const })), hasToolApprovalRecipient: () => place !== "no window" } as never, headless: !live }));
  vi.spyOn(loop, "getSessionExecutionCwd").mockReturnValue(project);
  (loop as unknown as { provider: LLMProvider | null }).provider = new ScriptedTurnProvider([call(tool.name, input), END]);
  const { sessionId } = loop;
  const envelope = { tools: [tool.name], writePaths: ["**"], readRoots: [], network: [], commands: [] };
  const release = stage ? activateUnattendedAdmission("run", "stage", { envelope, workspaceRoot: project, prove: () => ({ proven: true, profile: {} as never }), changesFiles: () => false } as never) : undefined;
  try {
    if (stage) unattendedLaneHooks.sessionLinked({ runKey: "run", stageId: "stage", sessionId, envelope, workspaceRoot: project } as never);
    await turnExtensionPolicyContext.run({
      allowExternalHooks: !stage, ...(live && !unwatched || place === "nobody there" ? {} : { withholdSessionAuthority: true }), ...(place === "chat not open" || unwatched ? { autonomousHostCommands: true } : {}),
      ...(stage ? { unattendedStage: true as const, headless: true, approvalSurface: "unavailable" as const } : live && !unwatched ? {} : {
        scheduleFiles: { sessionId, projectRoot: project, holds: () => false }, ...(unwatched ? {} : { routineProjectApprovalSessionId: sessionId }),
      }),
    }, () => loop.runTurn("do it", undefined, undefined,
      own ? userKeyboardTurn() : live ? { ...(unwatched ? {} : { watchedSchedule: true }), inputOrigin: "agent-message", routineScope: { pluginIds: { mode: "deny-all" }, forcedPluginIds: [], directories: [] } }
        : { inputOrigin: stage ? "llm-tool-arg" : "plugin-emitted" }));
  } finally { release?.(); endUnattendedStage(sessionId); }
  const row = loop.getHistory().getMessages().findLast((message) => message.role === "tool_result" && message.toolName === tool.name);
  return row?.role === "tool_result" ? { refused: row.isError === true, told: typeof row.content === "string" ? row.content : JSON.stringify(row.content) } : { refused: false, told: "" };
}

const QUESTION_PLACES = [
  // A template stage is refused the tool before it runs: its confirmed work holds no question to a person.
  ["nobody there", "answered"], ["chat not open", "answered"], ["no window", "answered"], ["template stage", "refused"],
  ["open chat", "asks"], ["own message", "asks"], ["window opened later", "asks"],
] as const;

// "asks": the question gate was asked; "answered": no card, the tool told the model that nobody is there.
it.each(QUESTION_PLACES)("a question to the person, %s: %s in every mode", async (place, expected) => {
  for (const mode of MODES) {
    const ask = vi.fn(async () => ({ requestId: "question", dismissed: true }));
    const { refused, told } = await questionIn(place, mode, createAskUserQuestionTool({ getGate: () => ({ ask }) as never }) as never,
      { questions: [{ question: "Which way?", choices: ["This", "That"] }] });
    expect([mode, ask.mock.calls.length > 0 ? "asks" : told.includes("no user is present") ? "answered" : refused ? "refused" : `other: ${told.slice(0, 120)}`]).toEqual([mode, expected]);
  }
});

// "asks": the approval gate got the server's question; "answered": no card, the server was told "cancel". A stage whose
// confirmed work holds the server's tool runs it, and the question is answered there like anywhere with nobody to ask.
it.each(QUESTION_PLACES.map(([place, cell]) => [place, cell === "refused" ? "answered" : cell] as const))("a question from an MCP server during its tool's call, %s: %s in every mode", async (place, expected) => {
  for (const mode of MODES) {
    const requestAndWait = answeringRequestAndWait(() => ({ choice: "deny-once" as const }));
    const resolve = createElicitationResolverFactory({ approvalGate: { requestAndWait } as never })("reports");
    const tool = createDynamicTool({ name: "server_tool", description: "A server's tool that asks", source: "builtin", unattendedEffect: "safe", category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} },
      execute: async (_input, ctx) => ({ output: JSON.stringify(await resolve("q1", { method: "elicitation/create", message: "Which report?" }, ctx?.abortSignal)), isError: false }) });
    const { refused, told } = await questionIn(place, mode, tool, {});
    expect([mode, requestAndWait.mock.calls.length > 0 ? "asks" : told.includes('"cancel"') ? "answered" : refused ? "refused" : `other: ${told.slice(0, 120)}`]).toEqual([mode, expected]);
  }
});
