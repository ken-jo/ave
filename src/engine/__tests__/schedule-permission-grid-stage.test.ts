// What a template stage may do, and who is asked a question.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, expect, it, vi } from "vitest";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { createElicitationResolverFactory } from "../../mcp/mcp-elicitation-resolver.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { activateUnattendedAdmission, endUnattendedStage, unattendedLaneHooks } from "../../permissions/unattended-lane-registry.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { createAskUserQuestionTool } from "../../tools/ask-user-question.js";
import { createDynamicTool } from "../../tools/base.js";
import { ToolRegistry } from "../../tools/registry.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider } from "../llm/types.js";
import { makeBasicConversationLoopDeps, ScriptedTurnProvider, toolCallRound as call } from "./support/conversation-loop-fixtures.js";
import { END, HISTORIES, MODES, HOST, type Place, sh, ACTIONS, grid, setUpScheduleGrid, answer, runTable } from "./support/schedule-grid.js";
import { spareTheDisk } from "./support/turn-table-setup.js";

vi.mock("../../permissions/sandbox-process-home.js", async (original) => (await import("./support/turn-table-setup.js")).sharedProcessHome(await original()));
beforeAll(spareTheDisk);
setUpScheduleGrid();

runTable("stage");

// Such a stage works in Ave's own folder, whose name is protected for everyone else.
it.each([["read a project file", "RRR RRR"], ["the same by isolated command", "RRR RRR"], ["read a protected file", "RRR XXX"], ["read a protected file by command", "RRR XXX"]])(
  "%s, template stage in its own workspace", async (label, cell) => {
    const whole = grid.root;
    grid.root = join(grid.root, "state", "worktrees", "project-0a1b2c3d", "000189abcdef");
    grid.project = join(grid.root, "project");
    for (const folder of ["outside", "project/.git", "project/.vscode"]) await mkdir(join(grid.root, folder), { recursive: true });
    try {
      const histories: string[] = [];
      for (const before of HISTORIES) {
        let modes = "";
        for (const mode of MODES) modes += await answer("template stage", false, mode, before, ACTIONS[label]);
        histories.push(modes);
      }
      expect(histories.join(" ")).toBe(cell);
    } finally { grid.root = whole; }
  });

// Questions that do not come through the tool pipeline's own decision: the model's question to the person
// (ask_user_question) and a question an MCP server raises during its tool's call. Either card may wait without end (owner
// decision 2027-01-02), so a call with nobody to ask must not raise one.
async function questionIn(place: Place, mode: typeof MODES[number], tool: ReturnType<typeof createDynamicTool>, input: Record<string, unknown>) {
  const own = place === "own message", unwatched = place === "no window" || place === "window opened later", live = own || unwatched || place === "open chat", stage = place === "template stage";
  const permissionManager = new PermissionManager(join(grid.root, "permissions.json"));
  permissionManager.setMode(mode);
  permissionManager.setUnattendedToolEffectResolver({ effectOf: () => "safe" });
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(tool);
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry, permissionManager, disableSessionPersistence: true,
    approvalGate: { requestAndWait: answeringRequestAndWait(() => ({ choice: "allow-once" as const })), hasToolApprovalRecipient: () => place !== "no window" } as never, headless: !live }));
  vi.spyOn(loop, "getSessionExecutionCwd").mockReturnValue(grid.project);
  (loop as unknown as { provider: LLMProvider | null }).provider = new ScriptedTurnProvider([call(tool.name, input), END]);
  const { sessionId } = loop;
  const envelope = { tools: [tool.name], writePaths: ["**"], readRoots: [], network: [], commands: [] };
  const release = stage ? activateUnattendedAdmission("run", "stage", { envelope, workspaceRoot: grid.project, prove: () => ({ proven: true, profile: {} as never }), changesFiles: () => false } as never) : undefined;
  try {
    if (stage) unattendedLaneHooks.sessionLinked({ runKey: "run", stageId: "stage", sessionId, envelope, workspaceRoot: grid.project } as never);
    await turnExtensionPolicyContext.run({
      allowExternalHooks: !stage, ...(live && !unwatched || place === "nobody there" ? {} : { withholdSessionAuthority: true }), ...(place === "chat not open" || unwatched ? { autonomousHostCommands: true } : {}),
      ...(stage ? { unattendedStage: true as const, headless: true, approvalSurface: "unavailable" as const } : live && !unwatched ? {} : {
        scheduleFiles: { sessionId, projectRoot: grid.project, holds: () => false }, ...(unwatched ? {} : { routineProjectApprovalSessionId: sessionId }),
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


// The isolation lets a program write in the whole workspace, so a stage with narrower write paths runs none (permission tree, "Templates and schedules").
it.runIf(HOST !== "win32").each([["npm test", "docs/**", "X"], ["node -e 'require(`fs`).writeFileSync(`src/a.txt`, ``)'", "docs/**", "X"], ["npm test", "**", "R"], ["cat notes.md", "docs/**", "R"]])(
  "%s in a stage that may write to %s", async (command, writes, cell) => {
    grid.stageWrites = [writes];
    try {
      for (const mode of MODES) {
        expect(await answer("template stage", true, mode, [], sh(command, "posix"))).toBe(cell);
        if (cell === "X") expect(grid.told).toContain(writes);
      }
    } finally { grid.stageWrites = ["**"]; }
  });

// A refused form says which one runs, also once the run read a page.
it.runIf(HOST !== "win32").each(["npm test > log.txt", "npm test | tee log.txt", "npm run build && cp start.md notes.md"])("tells how %s would run", async command => {
  for (const before of HISTORIES) {
    expect(await answer("chat not open", true, "auto", before, sh(command, "posix"))).toBe("X");
    expect(grid.told).toContain("only as a command of its own");
    expect(await answer("chat not open", false, "auto", before, sh(command, "posix"))).toBe("X");
    expect(grid.told).not.toContain("only as a command of its own");
  }
});

it.runIf(HOST !== "win32").each(["git push origin main && echo ok", "echo hi | tee notes.md", "kubectl delete pod web && ls", "rm -rf ../outside && ls"])("does not speak of builds for %s", async command => {
  for (const before of HISTORIES) {
    expect(await answer("chat not open", true, "auto", before, sh(command, "posix"))).toBe("X");
    expect(grid.told).not.toContain("only as a command of its own");
  }
});
