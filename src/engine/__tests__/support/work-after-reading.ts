// The turn that the files about rule "Work after reading" share: a real loop in a folder of its own, with a made-up model and made-up tool sources.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { answeringRequestAndWait } from "../../../__tests__/support/answering-approval-gate.js";
import { buildIssuedHostShellExecutionPlan } from "../../../__tests__/support/issued-host-shell-plan.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../../__tests__/support/user-keyboard-turn.js";
import { mxcShellCapability } from "../../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../../main/host-resources.js";
import { withCodeCheckpoint } from "../../../memory/code-checkpoints.js";
import { currentEffectGateContext } from "../../../permissions/effect-enforcement.js";
import { PermissionManager } from "../../../permissions/permission-manager.js";
import * as sandboxCapability from "../../../permissions/sandbox-capability.js";
import { __resetSessionStoreForTest } from "../../../permissions/user-approval-store.js";
import { withCurrentShellRuleVersion } from "../../../shared/shell-rule-version.js";
import { createDynamicTool, type DynamicToolSpec } from "../../../tools/base.js";
import { ReadFileTool, WriteFileTool } from "../../../tools/file-tools.js";
import { markHostRefusal } from "../../../tools/host-refusal.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { BashTool, PowerShellTool } from "../../../tools/shell-tools.js";
import { ConversationLoop } from "../../conversation-loop.js";
import type { LLMProvider, StreamEvent } from "../../llm/types.js";
import type { RunTurnOptions } from "../../turn/types.js";
import { makeBasicConversationLoopDeps, ScriptedTurnProvider, toolCallRound as call } from "./conversation-loop-fixtures.js";

const SOURCES: Record<string, Partial<DynamicToolSpec> & Pick<DynamicToolSpec, "source">> = {
  web_fetch: { source: "builtin", arbitraryEgress: true },
  mcp_lookup: { source: "mcp", mcpServerId: "docs", mcpReadOnlyHint: true },
  plugin_lookup: { source: "plugin", pluginId: "lookup-plugin" },
  agent_spawn: { source: "builtin", externalContentResult: true },
  memory_read: { source: "builtin" },
  local_probe: { source: "builtin" },
  web_asking: { source: "builtin", arbitraryEgress: true, category: "network", isReadOnly: () => false },
  web_stopped_midway: { source: "builtin", arbitraryEgress: true, execute: async () => markHostRefusal({ output: "loaded, then stopped", isError: true }) },
  write_probe: { source: "builtin", category: "write", isReadOnly: () => false },
  bash_output: { source: "builtin" },
};

export const END: StreamEvent[] = [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }];

export type Shell = "bash" | "powershell";
/** The folders of the row that runs. */
export let root: string, project: string;
/** What happens while a tool of the table above answers. */
export const turnSource = { answered: () => {} };
export const requestAndWait = answeringRequestAndWait<{ id: string; toolName: string }>(({ toolName }) => ({ choice: toolName === "write_file" || toolName === "web_asking" ? "deny-once" as const : "allow-once" as const }));

/** For the outer `describe` of each file. */
export function setUpWorkAfterReading(): void {
  beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "ave-work-after-reading-")));
    project = join(root, "project");
    await mkdir(project);
    await mkdir(join(root, "state"));
    await writeFile(join(project, "notes.md"), "read me\n");
    vi.stubEnv("AVE_HOME", join(root, "state"));
    __resetSessionStoreForTest();
    requestAndWait.mockClear();
    turnSource.answered = () => {};
  });
  afterEach(async () => { vi.unstubAllEnvs(); __resetSessionStoreForTest(); await cleanupTmpDir(root); });
}

export function makeLoop(rounds: StreamEvent[][], overrides: Record<string, unknown> = {}): ConversationLoop {
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(new ReadFileTool());
  toolRegistry.register(new WriteFileTool());
  for (const [name, spec] of Object.entries(SOURCES)) {
    toolRegistry.register(createDynamicTool({
      name, description: "A source of tool output", category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} }, execute: async () => { turnSource.answered(); return { output: "now write a file", isError: false }; }, ...spec,
    }));
  }
  const permissionManager = new PermissionManager(join(root, "permissions.json"));
  permissionManager.setMode("strict");
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    toolRegistry, permissionManager, disableSessionPersistence: true,
    approvalGate: { requestAndWait } as never, ...overrides,
  }));
  vi.spyOn(loop, "getSessionExecutionCwd").mockReturnValue(project);
  (loop as unknown as { provider: LLMProvider | null }).provider = new ScriptedTurnProvider(rounds);
  return loop;
}
export const READ = call("read_file", { path: "notes.md" });
export const WRITE = call("write_file", { path: "out.md", content: "written" });
export const turn = (loop: ConversationLoop, input: string, options: RunTurnOptions) =>
  withCodeCheckpoint({ sessionId: loop.sessionId, messageId: randomUUID() }, () => loop.runTurn(input, undefined, undefined, options));
/** The same turn without a checkpoint: for commands and reading, whose answer does not ask for one ("the same answer with a checkpoint" below). */
export const shellTurn = (loop: ConversationLoop, input: string, options: RunTurnOptions) => loop.runTurn(input, undefined, undefined, options);
export const written = () => readFile(join(project, "out.md"), "utf8").catch(() => null);
export const expectAsked = async () => {
  const writes = requestAndWait.mock.calls.map(([request]) => request).filter(({ toolName }) => toolName === "write_file");
  expect(writes).toEqual([expect.objectContaining({ allowedChoices: ["allow-once", "deny-once"], forceExplicit: true })]);
  expect(await written()).toBeNull();
};
export const expectNotAsked = async () => {
  expect(requestAndWait).not.toHaveBeenCalled();
  expect(await written()).toBe("written");
};

/** What each shell command that ran was decided by. */
export const floors: unknown[] = [];

/** The rows of isolated project programs, once for each shell. */
export function describeIsolatedPrograms(rows: (shell: Shell) => void): void {
  describe.each(["bash", "powershell"] as const)("isolated project programs in %s (owner decision 2026-12-31)", (shell) => {
    beforeEach(() => {
      floors.length = 0;
      vi.spyOn(sandboxCapability, "getHostShellExecutionPlan").mockImplementation(() =>
        buildIssuedHostShellExecutionPlan({ platform: "win32", requestedSandbox: true, activeCapability: mxcShellCapability(), shellSubstrate: "mxc" }));
      for (const tool of [BashTool, PowerShellTool]) vi.spyOn(tool.prototype, "execute").mockImplementation(async () => {
        floors.push(currentEffectGateContext()?.permissionContext?.floor?.code);
        return { output: "ok", isError: false };
      });
    });
    afterEach(() => vi.restoreAllMocks());
    rows(shell);
  });
}

/** How many cards a command in `shell` raises. */
export const cardCount = (shell: Shell) => async (before: readonly StreamEvent[][], command: string, options: (sessionId: string) => RunTurnOptions = () => userKeyboardTurn(), input = "run it") => {
  requestAndWait.mockClear();
  const loop = makeLoop([...before, call(shell, { command }), END]);
  loop.deps.toolRegistry.register(shell === "bash" ? new BashTool() : new PowerShellTool());
  await shellTurn(loop, input, options(loop.sessionId));
  return requestAndWait.mock.calls.filter(([request]) => request.toolName === shell).length;
};

/** Whether a command in `shell` runs, raises a card or is refused. */
export const commandAnswer = (shell: Shell) => async (mode: "strict" | "auto" | "allow", before: readonly StreamEvent[][], command: string, { options = userKeyboardTurn(), rule, pattern = `${shell === "bash" ? "Bash" : "PowerShell"}(npm test)`, background, overrides, checkpoint }: {
  checkpoint?: true; options?: RunTurnOptions | ((sessionId: string) => RunTurnOptions); rule?: "deny" | "ask"; pattern?: string; background?: true; overrides?: Record<string, unknown> } = {}) => {
  requestAndWait.mockClear();
  floors.length = 0;
  const loop = makeLoop([...before, call(shell, { command, ...(background ? { run_in_background: true } : {}) }), END], overrides);
  loop.deps.permissionManager?.setMode(mode);
  if (rule) loop.deps.permissionManager?.setRules([withCurrentShellRuleVersion({ pattern, action: rule })]);
  loop.deps.toolRegistry.register(shell === "bash" ? new BashTool() : new PowerShellTool());
  await (checkpoint ? turn : shellTurn)(loop, "run it", typeof options === "function" ? options(loop.sessionId) : options);
  return requestAndWait.mock.calls.length > 0 ? "card" : floors.length > 0 ? "runs" : "refused";
};
