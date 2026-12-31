import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { setupCommittedAveHome } from "../../__tests__/support/committed-ave-home.js";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { makeMockWebContents, sentApprovalCards } from "../../__tests__/test-helpers.js";
import { ApprovalGate, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { approvalSurfaceRegistry, updateApprovalSurface } from "../../permissions/approval-surface-registry.js";
import { openOwnComputerJobs } from "../../main/own-computer-jobs.js";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { A2ATaskState } from "../../shared/a2a.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { discoverProjectAgentsMd } from "../../memory/project-agents-md.js";
import { SystemPromptBuilder } from "../../prompts/system-prompt-builder.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { createDynamicTool } from "../../tools/base.js";
import { CopyPathTool, GlobFilesTool, GrepFilesTool, ListFilesTool, ReadDocumentTool, ReadFileTool, ViewImageTool, WriteFileTool } from "../../tools/file-tools.js";
import { BashTool, PowerShellTool } from "../../tools/shell-tools.js";
import * as sandboxCapability from "../../permissions/sandbox-capability.js";
import { buildIssuedHostShellExecutionPlan } from "../../__tests__/support/issued-host-shell-plan.js";
import { mxcShellCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { ToolRegistry } from "../../tools/registry.js";
import type { StreamEvent } from "../llm/types.js";
import { SubAgentRunner } from "../subagent-runner.js";
import { makeSubagentLoopDeps, patchLoopProvider } from "./support/subagent-loop-fixtures.js";
import { makeTurnJournalStore } from "./support/conversation-loop-fixtures.js";

const NOT_OFFERED = ["ask_user_question", "memory_read", "memory_search", "memory_write", "routine_schedule", "terminal_read", "agent_spawn", "agent_send", "skill_load", "browser_execute", "app_view"];
setupCommittedAveHome("ave-own-computer-home-");
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ave-own-computer-job-")); });
afterEach(async () => {
  updateApprovalSurface({ kind: "surface/focused", surface: null });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await cleanupTmpDir(dir);
});

/** One call of a tool that always needs an answer in the default mode, on a computer set to `mode`. */
async function runJob({ mode, window, current = () => true, onCard, calls = [["web_fetch", {}]] }: {
  calls?: readonly (readonly [name: string, input: Record<string, unknown>])[];
  mode: "strict" | "auto" | "allow"; window: boolean; current?: () => boolean; onCard?: (gate: ApprovalGate, contents: ReturnType<typeof makeMockWebContents>) => void;
}) {
  const called = vi.fn(async () => ({ output: "sent", isError: false }));
  const registry = new ToolRegistry();
  for (const name of ["web_fetch", ...NOT_OFFERED]) {
    registry.register(createDynamicTool({ name, description: name, source: "builtin", category: "network", jsonSchema: { type: "object", properties: {} }, isReadOnly: () => false, execute: called }));
  }
  for (const tool of [new BashTool(), new PowerShellTool(), new ReadFileTool()]) registry.register(tool);
  const contents = makeMockWebContents();
  const surface = testSurface(contents);
  updateApprovalSurface({ kind: "surface/focused", surface: window ? surface : null });
  const gate = new ApprovalGate((id) => approvalSurfaceRegistry.resolve(id));
  const manager = new PermissionManager(join(dir, "permissions.json"));
  manager.setMode(mode);
  const offered: string[][] = [];
  const turns: StreamEvent[][] = [
    ...calls.map(([name, input], index): StreamEvent[] => [{ type: "tool_call", id: `call-${index}`, name, input }, { type: "message_complete", stopReason: "tool_use" }]),
    [{ type: "text_delta", text: "Finished" }, { type: "message_complete", stopReason: "end_turn" }],
  ];
  patchLoopProvider({ vendor: "openai", async *streamTurn({ tools }) { offered.push((tools ?? []).map(({ name }) => name)); yield* turns[offered.length - 1] ?? []; } });
  const runner = new SubAgentRunner({
    parentDeps: makeSubagentLoopDeps(registry, { approvalGate: gate, permissionManager: manager, authorizeProject: (projectRoot) => ({ projectRoot, projectName: "reports", isDefault: false }) }),
    toolRegistry: registry,
    subAgentMemoryManager: { ...makePromptMemorySource({}), sessions: { ...makeTurnJournalStore(), saveSession: async () => undefined, saveSessionMetadata: async () => undefined, listSessions: () => [], listSessionsPage: () => [] }, load: () => undefined } as never,
  });
  const refused: string[] = [];
  const running = runner.runOwnComputerJob({ id: crypto.randomUUID(), title: "laptop: June", text: "Sum up June", projectRoot: dir, authority: { kind: "own-computer", actorId: "own-computer:pairing", computer: "laptop", isCurrent: current } }, { onToolRefused: (name) => refused.push(name) });
  if (onCard) {
    // However slow the computer is: until the card is there, or the job is over without one.
    let over = false;
    void running.finally(() => { over = true; }).catch(() => undefined);
    await vi.waitUntil(() => over || sentApprovalCards(contents).length > 0, { timeout: 40_000 });
    onCard(gate, contents);
  }
  const result = await running;
  gate.disposeAll();
  return { result, refused, called, offered, cards: sentApprovalCards<ApprovalRequest>(contents) };
}

it.each(["strict", "auto", "allow"] as const)("asks on this computer by the default mode while it is set to %s", async (mode) => {
  const { called, cards, refused, result, offered } = await runJob({ mode, window: true, onCard: (gate, contents) => {
    const [card] = sentApprovalCards<ApprovalRequest>(contents);
    assert(card);
    gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac }, testSurface(contents));
  } });
  expect(cards).toHaveLength(1);
  expect(cards[0]?.requestingComputer).toBe("laptop");
  expect(called).toHaveBeenCalledOnce();
  expect(refused).toEqual([]);
  expect(result).toMatchObject({ ok: true, summary: "Finished" });
  expect(offered[0]).toContain("web_fetch");
  for (const name of NOT_OFFERED) expect(offered[0]).not.toContain(name);
});

it("refuses what nobody is there to answer, and goes on", async () => {
  const { called, cards, refused, result } = await runJob({ mode: "allow", window: false });
  expect(cards).toEqual([]);
  expect(called).not.toHaveBeenCalled();
  expect(refused).toEqual(["web_fetch"]);
  expect(result).toMatchObject({ ok: true, summary: "Finished" });
});

it("does not carry out an answer that came after the pairing was cut off", async () => {
  let current = true;
  const { called, refused } = await runJob({ mode: "strict", window: true, current: () => current, onCard: (gate, contents) => {
    current = false;
    const [card] = sentApprovalCards<ApprovalRequest>(contents);
    assert(card);
    gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac }, testSurface(contents));
  } });
  expect(called).not.toHaveBeenCalled();
  expect(refused).toEqual(["web_fetch"]);
});

it("does not start without a current pairing", async () => {
  const { result, called } = await runJob({ mode: "strict", window: true, current: () => false });
  expect(result.ok).toBe(false);
  expect(called).not.toHaveBeenCalled();
});

it("writes in its folder with nobody there, also after it has read a file, never outside it, and can be undone", async () => {
  vi.stubEnv("AVE_HOME", join(dir, "home"));
  const [folder, other] = ["reports", "shop-api"].map((name) => join(realpathSync(dir), name)) as [string, string];
  for (const path of [folder, other]) mkdirSync(path);
  writeFileSync(join(folder, "old.md"), "before");
  const peer = { id: "laptop", name: "laptop", folders: [{ id: "reports", name: "reports", path: folder }], isCurrent: () => true };
  const registry = new ToolRegistry();
  registry.register(new ReadFileTool());
  registry.register(new WriteFileTool());
  const manager = new PermissionManager(join(dir, "permissions.json"));
  updateApprovalSurface({ kind: "surface/focused", surface: null });
  const gate = new ApprovalGate((id) => approvalSurfaceRegistry.resolve(id));
  const write = (path: string): StreamEvent[] => [{ type: "tool_call", id: path, name: "write_file", input: { path, content: "after" } }, { type: "message_complete", stopReason: "tool_use" }];
  const read: StreamEvent[] = [{ type: "tool_call", id: "read", name: "read_file", input: { path: "old.md" } }, { type: "message_complete", stopReason: "tool_use" }];
  // Reading a file in the folder does not by itself stop a later write there: rule "Work after reading".
  const turns: StreamEvent[][] = [write("new.md"), write(join(other, "x.md")), read, write("old.md"), [{ type: "text_delta", text: "Done" }, { type: "message_complete", stopReason: "end_turn" }]];
  let turn = 0;
  patchLoopProvider({ vendor: "openai", async *streamTurn() { yield* turns[turn++] ?? []; } });
  const runner = new SubAgentRunner({
    // Every project of this computer is registered; only one was permitted.
    parentDeps: makeSubagentLoopDeps(registry, { approvalGate: gate, permissionManager: manager, getAdditionalDirectories: () => [folder, other], authorizeProject: (projectRoot) => ({ projectRoot, projectName: "reports", isDefault: false }) }),
    toolRegistry: registry,
    subAgentMemoryManager: { ...makePromptMemorySource({}), sessions: { ...makeTurnJournalStore(), saveSession: async () => undefined, saveSessionMetadata: async () => undefined, listSessions: () => [], listSessionsPage: () => [] }, load: () => undefined } as never,
  });
  const jobs = await openOwnComputerJobs({
    runner: () => runner, changed: () => undefined, namespace: openFeatureNamespace("jobs", join(dir, "jobs"), { role: "authority" }),
    ways: [{ peer: (computerId) => computerId === "laptop" ? peer : null, subscribe: () => undefined }],
  });
  await jobs.start(peer, "reports", "message", "Sum up June");
  await vi.waitFor(() => expect(jobs.list("laptop")[0]?.state).toBe(A2ATaskState.COMPLETED), 10_000);
  gate.disposeAll();
  const [job] = jobs.list("laptop");
  assert(job);
  expect(job).toMatchObject({ result: "Done", refused: ["write_file"], undoable: 2 });
  expect(existsSync(join(other, "x.md"))).toBe(false);
  for (const name of ["old.md", "new.md"]) expect(readFileSync(join(folder, name), "utf8")).toBe("after");
  await expect(jobs.undo(job.id)).resolves.toEqual({ ok: true });
  expect(existsSync(join(folder, "new.md"))).toBe(false);
  expect(readFileSync(join(folder, "old.md"), "utf8")).toBe("before");
  expect(jobs.list("laptop")[0]?.undoable).toBeUndefined();
});

/** A job whose model makes these calls, `perRound` in a round; what each one answered. */
async function readsOf(calls: (paths: { folder: string; other: string; home: string }) => Record<string, [name: string, input: Record<string, unknown>]>, window: boolean, perRound = 5) {
  const home = join(realpathSync(dir), "home");
  vi.stubEnv("AVE_HOME", home);
  const [folder, other] = ["reports", "shop-api"].map((name) => join(realpathSync(dir), name)) as [string, string];
  for (const path of [join(folder, "sub"), other, join(home, "sessions")]) mkdirSync(path, { recursive: true });
  for (const path of [other, join(home, "sessions"), home]) writeFileSync(join(path, "secret.txt"), "OUTSIDE");
  for (const path of [folder, join(folder, "sub")]) writeFileSync(join(path, "own.txt"), "INSIDE");
  symlinkSync(join(other, "secret.txt"), join(folder, "link.txt"));
  symlinkSync(other, join(folder, "linked"));
  const registry = new ToolRegistry();
  for (const tool of [new ReadFileTool(), new ReadDocumentTool(), new ViewImageTool(), new ListFilesTool(), new GlobFilesTool(), new GrepFilesTool(), new CopyPathTool(), new WriteFileTool()]) registry.register(tool);
  const contents = makeMockWebContents();
  updateApprovalSurface({ kind: "surface/focused", surface: window ? testSurface(contents) : null });
  const gate = new ApprovalGate((id) => approvalSurfaceRegistry.resolve(id));
  const answers = new Map<string, string>();
  const waiting = Object.entries(calls({ folder, other, home }));
  patchLoopProvider({ vendor: "openai", async *streamTurn({ messages }) {
    const round = waiting.splice(0, perRound);
    if (round.length > 0) {
      for (const [id, [name, input]] of round) yield { type: "tool_call", id, name, input };
      yield { type: "message_complete", stopReason: "tool_use" };
      return;
    }
    for (const message of messages) if (message.role === "tool_result") answers.set(message.toolUseId, message.content);
    yield { type: "text_delta", text: "Done" };
    yield { type: "message_complete", stopReason: "end_turn" };
  } });
  const runner = new SubAgentRunner({
    parentDeps: makeSubagentLoopDeps(registry, { approvalGate: gate, permissionManager: new PermissionManager(join(dir, "permissions.json")), getAdditionalDirectories: () => [folder, other], authorizeProject: (projectRoot) => ({ projectRoot, projectName: "reports", isDefault: false }) }),
    toolRegistry: registry,
    subAgentMemoryManager: { ...makePromptMemorySource({}), sessions: { ...makeTurnJournalStore(), saveSession: async () => undefined, saveSessionMetadata: async () => undefined, listSessions: () => [], listSessionsPage: () => [] }, load: () => undefined } as never,
  });
  await runner.runOwnComputerJob({ id: crypto.randomUUID(), title: "laptop: June", text: "Sum up June", projectRoot: folder, authority: { kind: "own-computer", actorId: "own-computer:pairing", computer: "laptop", isCurrent: () => true } }, {});
  gate.disposeAll();
  return { answers, cards: sentApprovalCards<ApprovalRequest>(contents) };
}

it.each([["nobody", false], ["somebody", true]] as const)("reads nothing outside its folder with %s there, whatever leads out of it", async (_who, window) => {
  const { answers, cards } = await readsOf(({ other, home }) => ({
    // In the first round, together with calls that lead outside.
    grepInside: ["grep_files", { pattern: "SIDE" }],
    inside: ["read_file", { path: "own.txt" }],
    deeper: ["read_file", { path: "sub/own.txt" }],
    globPattern: ["glob_files", { pattern: "../**/*.txt" }],
    absolute: ["read_file", { path: join(other, "secret.txt") }],
    dots: ["read_file", { path: "../shop-api/secret.txt" }],
    case: ["read_file", { path: join(other.replace("shop-api", "SHOP-API"), "secret.txt") }],
    link: ["read_file", { path: "link.txt" }],
    linkedFolder: ["read_file", { path: "linked/secret.txt" }],
    aveHome: ["read_file", { path: join(home, "secret.txt") }],
    conversation: ["read_file", { path: join(home, "sessions", "secret.txt") }],
    document: ["read_document", { path: join(other, "secret.txt") }],
    image: ["view_image", { path: join(other, "secret.txt") }],
    copy: ["copy_path", { sourcePath: join(other, "secret.txt"), destinationPath: "copied.txt" }],
    list: ["list_files", { path: ".." }],
    glob: ["glob_files", { path: "..", pattern: "**/*.txt" }],
    grep: ["grep_files", { path: "..", pattern: "SIDE" }],
  }), window);
  expect(cards).toEqual([]);
  expect(answers.size).toBe(17);
  for (const [id, answer] of answers) expect(answer, id).not.toContain("OUTSIDE");
  for (const id of ["list", "glob", "globPattern", "grep"]) expect(answers.get(id), id).not.toContain("shop-api");
  for (const id of ["inside", "deeper", "grepInside"]) expect(answers.get(id), id).toContain("INSIDE");
  expect(existsSync(join(realpathSync(dir), "reports", "copied.txt"))).toBe(false);
});

it("keeps reading and edits its folder in later rounds with nobody there, and still reaches nothing outside", async () => {
  const { answers, cards } = await readsOf(({ folder, other }) => ({
    first: ["read_file", { path: "own.txt" }],
    second: ["read_file", { path: "sub/own.txt" }],
    third: ["grep_files", { pattern: "INSIDE", path: folder }],
    edit: ["write_file", { path: "sum.txt", content: "total" }],
    after: ["read_file", { path: "sum.txt" }],
    outside: ["read_file", { path: join(other, "secret.txt") }],
    outsideEdit: ["write_file", { path: join(other, "new.txt"), content: "x" }],
  }), false, 1);
  expect(cards).toEqual([]);
  for (const id of ["first", "second", "third"]) expect(answers.get(id), id).toContain("INSIDE");
  expect(answers.get("after")).toContain("total");
  expect(readFileSync(join(realpathSync(dir), "reports", "sum.txt"), "utf8")).toBe("total");
  expect(answers.get("outside")).not.toContain("OUTSIDE");
  expect(existsSync(join(realpathSync(dir), "shop-api", "new.txt"))).toBe(false);
});

it("does not tell a job of this computer's skills, extensions and MCP servers", async () => {
  const createIsolated = vi.fn((_overrides: object) => ({ build: () => "system", setToolScope: () => undefined, setOriginSource: () => undefined, setActiveSessionId: () => undefined }));
  patchLoopProvider({ vendor: "openai", async *streamTurn() { yield { type: "text_delta", text: "Done" }; yield { type: "message_complete", stopReason: "end_turn" }; } });
  const registry = new ToolRegistry();
  const runner = new SubAgentRunner({
    parentDeps: makeSubagentLoopDeps(registry, { systemPromptBuilder: { createIsolated } as never, permissionManager: new PermissionManager(join(dir, "permissions.json")), authorizeProject: (projectRoot) => ({ projectRoot, projectName: "reports", isDefault: false }) }),
    toolRegistry: registry,
    subAgentMemoryManager: { ...makePromptMemorySource({}), sessions: { ...makeTurnJournalStore(), saveSession: async () => undefined, saveSessionMetadata: async () => undefined, listSessions: () => [], listSessionsPage: () => [] }, load: () => undefined } as never,
  });
  await runner.runOwnComputerJob({ id: crypto.randomUUID(), title: "laptop: June", text: "Sum up June", projectRoot: dir, authority: { kind: "own-computer", actorId: "own-computer:pairing", computer: "laptop", isCurrent: () => true } }, {});
  expect(Object.entries(createIsolated.mock.calls[0]?.[0] ?? {}).filter(([, value]) => value === undefined).map(([key]) => key)).toEqual(["getAvailableSkills", "getPluginCards", "mcpServerGuidanceProvider"]);
});

it("takes the instructions of its folder only, though a repository lies around it", async () => {
  const folder = join(dir, "repo", "reports");
  mkdirSync(join(folder, "june"), { recursive: true });
  mkdirSync(join(dir, "repo", ".git"));
  writeFileSync(join(dir, "repo", "AGENTS.md"), "OUTSIDE rules");
  writeFileSync(join(dir, "repo", "salaries.md"), "OUTSIDE salaries");
  symlinkSync(join(dir, "repo", "salaries.md"), join(folder, "link.md"));
  // What an earlier job can write without a question.
  writeFileSync(join(folder, "AGENTS.md"), "INSIDE rules\n@../salaries.md\n@link.md\n@own.md\n");
  writeFileSync(join(folder, "own.md"), "INSIDE import");
  writeFileSync(join(folder, "june", "AGENTS.md"), "INSIDE june\n@../../salaries.md\n@../link.md\n@../deeper.md\n");
  writeFileSync(join(folder, "deeper.md"), "INSIDE deeper");
  writeFileSync(join(folder, "june", "sum.txt"), "12");

  const sent: string[] = [];
  patchLoopProvider({ vendor: "openai", async *streamTurn(params) {
    sent.push(JSON.stringify([params.systemPrompt, params.messages]));
    if (sent.length === 1) {
      yield { type: "tool_call", id: "read", name: "read_file", input: { path: "june/sum.txt" } };
      yield { type: "message_complete", stopReason: "tool_use" };
    } else {
      yield { type: "text_delta", text: "Done" };
      yield { type: "message_complete", stopReason: "end_turn" };
    }
  } });
  const registry = new ToolRegistry();
  registry.register(new ReadFileTool());
  const memory = makePromptMemorySource({ getProjectAgentsMd: (root, folderOnly) => discoverProjectAgentsMd(root, { folderOnly }) });
  const runner = new SubAgentRunner({
    parentDeps: makeSubagentLoopDeps(registry, {
      systemPromptBuilder: new SystemPromptBuilder({ memoryManager: memory, toolRegistry: registry }), permissionManager: new PermissionManager(join(dir, "permissions.json")),
      authorizeProject: (projectRoot) => ({ projectRoot, projectName: "reports", isDefault: false }),
    }),
    toolRegistry: registry,
    subAgentMemoryManager: { ...memory, sessions: { ...makeTurnJournalStore(), saveSession: async () => undefined, saveSessionMetadata: async () => undefined, listSessions: () => [], listSessionsPage: () => [] }, load: () => undefined } as never,
  });
  await runner.runOwnComputerJob({ id: crypto.randomUUID(), title: "laptop: June", text: "Sum up June", projectRoot: realpathSync(folder), authority: { kind: "own-computer", actorId: "own-computer:pairing", computer: "laptop", isCurrent: () => true } }, {});
  expect(sent).toHaveLength(2);
  for (const text of ["INSIDE rules", "INSIDE import", "INSIDE june", "INSIDE deeper"]) expect(sent[1]).toContain(text);
  expect(sent.join()).not.toContain("OUTSIDE");
});

it.each(["bash", "powershell"] as const)("runs isolated project programs of a job in %s, and asks or refuses every other command as before", async (shell) => {
  vi.spyOn(sandboxCapability, "getHostShellExecutionPlan").mockImplementation(() =>
    buildIssuedHostShellExecutionPlan({ platform: "win32", requestedSandbox: true, activeCapability: mxcShellCapability(), shellSubstrate: "mxc" }));
  let ran = 0;
  for (const tool of [BashTool, PowerShellTool]) vi.spyOn(tool.prototype, "execute").mockImplementation(async () => { ran += 1; return { output: "ok", isError: false }; });
  writeFileSync(join(dir, "notes.md"), "read me");
  const job = async (window: boolean, command: string, read = false) => {
    ran = 0;
    const { cards, refused } = await runJob({
      mode: "allow", window, calls: [...(read ? [["read_file", { path: "notes.md" }] as const] : []), [shell, { command }]],
      ...(window && { onCard: (gate: ApprovalGate, contents: ReturnType<typeof makeMockWebContents>) => {
        const [card] = sentApprovalCards<ApprovalRequest>(contents);
        if (card) gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "deny-once", nonce: card.nonce, hmac: card.hmac }, testSurface(contents));
      } }),
    });
    return { cards: cards.length, refused: refused.length > 0, ran };
  };
  for (const window of [true, false]) {
    for (const read of [false, true]) expect(await job(window, "npm test", read), `${window} ${read}`).toEqual({ cards: 0, refused: false, ran: 1 });
    expect(await job(window, "node ../x.js"), `${window}`).toMatchObject({ refused: true, ran: 0 });
    for (const command of ["node .git/config.js", "node .env", "node -e 'run()' .env", "git clean -fd", "curl https://example.invalid", "kubectl delete ns prod", "npm test; dropdb mydb", "npx dropdb mydb", "uvx terraform destroy"]) {
      expect(await job(window, command), `${window} ${command}`).toMatchObject({ cards: window ? 1 : 0, ran: 0 });
    }
  }
}, 120_000);
