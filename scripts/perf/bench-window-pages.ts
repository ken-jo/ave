// Time in the main process to answer the reads that opening the work board, a large folder, the memory panel and the schedules make.
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The repository has no Bun types; these are the parts used here.
declare const Bun: {
  Glob: new (pattern: string) => { scan(options: { cwd: string }): AsyncIterable<string> };
  plugin(options: { name: string; setup(build: { module(name: string, load: () => { loader: "object"; exports: object }): void }): void }): void;
};

const home = realpathSync(mkdtempSync(join(tmpdir(), "ave-bench-windows-")));
process.chdir(home); // The default project is the working directory.
process.env.AVE_HOME = home;
process.env.LOG_LEVEL ??= "info"; // As in a release build; frame logging is a development aid.
type Handler = (...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
class Stub {}
// Every value the source imports from electron exists; only the few this path calls do something.
const electron: Record<string, unknown> = {};
for await (const file of new Bun.Glob("src/**/*.ts").scan({ cwd: join(import.meta.dirname, "../..") })) {
  const source = readFileSync(join(import.meta.dirname, "../..", file), "utf8");
  for (const [, names = ""] of source.matchAll(/import \{([^}]*)\} from "electron"/g)) {
    for (const name of names.split(",")) electron[name.replace(/^\s*type\s+/, "").split(" as ")[0]?.trim() || "unused"] = Stub;
  }
}
Object.assign(electron, {
  app: Object.assign(new EventEmitter(), { isPackaged: false, getPath: () => home, getVersion: () => "0.0.0", getAppPath: () => home, getName: () => "bench" }),
  ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler), on() {} },
  protocol: { handle() {} },
  session: { defaultSession: { resolveProxy: async () => "DIRECT" } },
});
Bun.plugin({
  name: "electron-stub",
  setup(build) {
    build.module("electron", () => ({ loader: "object", exports: electron }));
  },
});

const { registerChatHandlers } = await import("../../src/ipc/domains/chat.js");
const { registerRoutineHandlers } = await import("../../src/ipc/domains/routines.js");
const { registerWorkApprovalsHandlers } = await import("../../src/ipc/domains/work-approvals.js");
const { registerWorkBoardHandlers } = await import("../../src/ipc/domains/work-board.js");
const { registerWorkspaceHandlers } = await import("../../src/ipc/domains/workspace.js");
const { getDefaultWorkspaceRoot } = await import("../../src/main/default-workspace-root.js");
const { CHANNELS } = await import("../../src/contract/app-contract.js");
const { ROUTINES, WORK_APPROVALS, WORK_BOARD } = await import("../../src/shared/ipc-channels.js");

const frame = { url: "file:///bench/index.html" };
const sender = Object.assign(new EventEmitter(), { id: 1, mainFrame: frame, isDestroyed: () => false, getType: () => "window", send() {} });
const event = { sender, senderFrame: frame };
const window = { id: 1, isDestroyed: () => false, isFocused: () => true, webContents: sender };
const text = "Reads the project's issues and pull requests, and writes a short summary of what changed. ".repeat(4);
const root = getDefaultWorkspaceRoot();
mkdirSync(root, { recursive: true });
const folder = join(root, "many");
mkdirSync(folder);
for (let index = 0; index < 1_000; index += 1) writeFileSync(join(folder, `file-${index}.ts`), "");
// A person with much to show: 300 items, 1,000 files in one folder, 200 schedules, 100 KB of remembered text.
const items = Array.from({ length: 300 }, (_, id) => ({
  id, title: `Item ${id}`, detail: text, status: "todo", status_resolved: "todo", priority: "medium",
  created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
}));
const routines = Array.from({ length: 200 }, (_, index) => ({
  id: `routine-${index}`, title: `Routine ${index}`, trigger: "schedule", execution: "llm-session", prePrompt: text,
  createdAt: "2026-01-01T00:00:00.000Z", schedule: { at: "2026-01-01T00:00:00.000Z", repeat: { kind: "daily" } },
}));
const memory = text.repeat(280);
const stars = Array.from({ length: 200 }, (_, index) => ({ id: `star-${index}`, sessionId: "session", messageIndex: index, role: "assistant", text }));
const loop = new Proxy({
  getSessionId: () => "session", getSessionKind: () => "main", getSessionProjectContext: () => ({}), permissionManager: undefined, deps: {},
} as Record<string, unknown>, { get: (target, key) => key in target ? target[key as string] : key === "then" ? undefined : () => undefined });
const sessions = new Proxy({ listSessionEntries: () => [] } as Record<string, unknown>, { get: (target, key) => key in target ? target[key as string] : () => undefined });
const deps = {
  conversationLoop: loop, memoryManager: { sessions, getMemoryIndex: () => memory, getUserPreferences: () => memory, getAgentsMdEditorDocument: () => ({ content: memory, baseline: "" }) },
  starredStore: { list: () => stars }, settingsService: { get: () => undefined, onChanged() {} }, toolRegistry: { getModelVisibleTools: () => [] },
  workBoardStore: { list: async () => ({ status: "ok", items }), listProposals: async () => ({ status: "ok", proposals: [] }), readApprovalItems: async () => [] },
  workBoardEngine: { projectTemplateRuns: async (rows: unknown[]) => rows }, routinesStore: { list: () => routines, listScheduleDisplay: () => routines, listInvalid: () => [] },
  pluginRuntime: { listPluginIds: () => [] }, getMainWindow: () => window, getAppWindows: () => [window],
} as never;
registerWorkBoardHandlers(deps);
registerWorkApprovalsHandlers(deps);
registerRoutineHandlers(deps);
registerWorkspaceHandlers(deps);
registerChatHandlers(deps);
async function call(channel: string, ...args: unknown[]) {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler for ${channel}`);
  const result = await handler(event, ...args) as { ok?: boolean } | null;
  if (result?.ok === false) throw new Error(`${channel}: ${JSON.stringify(result)}`);
  return result;
}
if (await call(WORK_BOARD.setProjectScope, root) as unknown !== true) throw new Error("the board shows no project");

const board = () => Promise.all([call(WORK_BOARD.list), call(WORK_APPROVALS.list, { projectRoot: root })]);
const folderView = () => Promise.all([call(CHANNELS.workspace.listRoots), call(CHANNELS.workspace.listDir, folder)]);
const memoryPanel = () => Promise.all([
  call(CHANNELS.memory.indexGet), call(CHANNELS.memory.userPrefsGet), call(CHANNELS.memory.agentsMdGet), call(CHANNELS.starred.list),
]);
const schedules = () => call(ROUTINES.list);
async function measure(run: () => Promise<unknown>) {
  for (let index = 0; index < 20; index += 1) await run();
  const samples: number[] = [];
  for (let index = 0; index < 7; index += 1) {
    const started = performance.now();
    await run();
    samples.push(performance.now() - started);
  }
  samples.sort((left, right) => left - right);
  return { medianMs: samples[3], p90Ms: samples[6] };
}
const listed = await call(WORK_BOARD.list) as unknown as { items: { detail?: string }[] };
if (listed.items.length !== 300 || listed.items[0]?.detail !== text) throw new Error("the board did not answer with its items");
const result = {
  item: "window-pages", openBoard: await measure(board), openFolder: await measure(folderView),
  openMemoryPanel: await measure(memoryPanel), openSchedules: await measure(schedules),
};
console.log(process.argv.includes("--json") ? JSON.stringify(result) : result);
rmSync(home, { recursive: true, force: true });
process.exit(0);
