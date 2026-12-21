/**
 * Builtin tool-definition cost per request, by window state, offline, through the real tool scope code.
 *
 *   bun scripts/perf/bench-builtin-tool-deferral.ts [--json]
 *
 * Registers a subset of the desktop builtins the way boot does (shell and file tools, then `registerBuiltinTools` with
 * terminal and browser deps, then the request_plugin and tool_search meta tools) on a fresh `ToolRegistry`. Memory,
 * background-shell, skill, routine, task and MCP-resource tools need live stores and are left out, so read the deltas as
 * absolute numbers; percentages are of this set only. Window
 * state comes from stub deps: a hosted session in window 1, with or without a browser tab in that window, and with or
 * without the conversation bound to a host terminal pane.
 *
 * Per state it resolves the turn's scope with `resolveToolScope` and builds the request's tool list with
 * `rebuildToolSchemas`, exactly as a turn does, then reports the loaded builtin count, the bytes of
 * `JSON.stringify({ tools })` and its estimated tokens, and the deferred-catalog lines the turn-context gains for any
 * deferred builtin (`- **name**: description`, as the catalog renders). Schema text never leaves the process: only sizes
 * and names are printed. The numbers are deterministic; there is nothing to time.
 */
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const scratch = join(REPO_ROOT, ".tmp-lane", `bench-builtin-tool-deferral-${process.pid}`);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(join(scratch, "home"), { recursive: true });
process.env.AVE_HOME = join(scratch, "home");

const json = process.argv.includes("--json");

const { ToolRegistry } = await import("../../src/tools/registry.js");
const { BashTool, PowerShellTool } = await import("../../src/tools/shell-tools.js");
const { createFileTools } = await import("../../src/tools/file-tools.js");
const { registerBuiltinTools, registerRequestPluginMetaTool, registerToolSearchMetaTool } = await import("../../src/boot/tools.js");
const { resolveToolScope, rebuildToolSchemas } = await import("../../src/engine/turn/tool-scope.js");
const { estimateTokens } = await import("../../src/shared/token-estimate.js");
const { SystemPromptBuilder } = await import("../../src/prompts/system-prompt-builder.js");
const { MemoryManager } = await import("../../src/memory/memory-manager.js");

type Registry = InstanceType<typeof ToolRegistry>;
type WorkflowDeps = Parameters<typeof registerBuiltinTools>[2];

const SESSION = "bench-session";
const WINDOW = 1;

interface WindowState { browserTab: boolean; terminalBound: boolean }
const surfaces: WindowState = { browserTab: false, terminalBound: false };

const unusedFetch = (async () => { throw new Error("bench: network is not used"); }) as unknown as typeof fetch;
const unused = (what: string) => () => { throw new Error(`bench: ${what} is not used`); };

function buildRegistry(): Registry {
  const registry = new ToolRegistry();
  registry.register(new BashTool());
  registry.register(new PowerShellTool());
  for (const tool of createFileTools()) registry.register(tool);
  const windowScope = {
    windowIdForHostedSession: (sessionId: string) => (sessionId === SESSION ? WINDOW : null),
    liveOriginSessionId: () => undefined,
  };
  const boundSurface = (windowId: number, sessionId: string) =>
    windowId === WINDOW && sessionId === SESSION && surfaces.terminalBound ? { kind: "terminal" as const, tabId: "term-1" } : undefined;
  const deps = {
    networkFetch: unusedFetch,
    singleHopNetworkFetch: unusedFetch,
    getAskUserQuestionGate: () => undefined,
    getSubAgentRunner: () => undefined,
    emitAgentSpawn: () => undefined,
    terminalRead: { ...windowScope, hostDisclosure: () => undefined, boundSurface },
    terminalRun: {
      ...windowScope,
      boundSurface,
      auditMismatch: unused("auditMismatch"),
      host: {
        session: () => undefined, placement: () => undefined, shellName: () => undefined, control: () => undefined,
        verifyShell: unused("verifyShell"), typeCommand: unused("typeCommand"), waitDisclosure: unused("waitDisclosure"),
      },
    },
    browser: {
      ...windowScope,
      tabs: {
        listTabs: (windowId: number) => (windowId === WINDOW && surfaces.browserTab ? [{ id: "b-1" }] : []),
        conversationSurface: boundSurface,
      },
      pickUploadFiles: unused("pickUploadFiles"),
      loadActions: unused("loadActions"),
      opensAgentTabs: () => true,
    },
  } as unknown as WorkflowDeps;
  const settings = { get: () => ({ provider: "duckduckgo" }), getSecret: () => null } as unknown as Parameters<typeof registerBuiltinTools>[1];
  registerBuiltinTools(registry, settings, deps);
  registerRequestPluginMetaTool(registry);
  registerToolSearchMetaTool(registry);
  return registry;
}

const STATES: Array<{ name: string; state: WindowState }> = [
  { name: "plain chat", state: { browserTab: false, terminalBound: false } },
  { name: "browser open", state: { browserTab: true, terminalBound: false } },
  { name: "terminal open", state: { browserTab: false, terminalBound: true } },
  { name: "both open", state: { browserTab: true, terminalBound: true } },
];

interface Row {
  state: string;
  loadedTools: number;
  toolBytes: number;
  toolTokens: number;
  deferredBuiltins: string[];
  catalogTokens: number;
  promptToolSectionChars: number;
  promptToolSectionTokens: number;
}

const registry = buildRegistry();
const builder = new SystemPromptBuilder({ memoryManager: new MemoryManager(), toolRegistry: registry });
builder.setActiveSessionId(SESSION);
const rows: Row[] = [];
for (const { name, state } of STATES) {
  Object.assign(surfaces, state);
  const scope = resolveToolScope("hello", { toolRegistry: registry } as Parameters<typeof resolveToolScope>[1], {
    lastTurnScope: null, lastTurnToolNames: null, sessionActivatedPluginIds: new Set(), sessionToolSearches: 0,
  }, new Set(), undefined, SESSION);
  const tools = rebuildToolSchemas(registry, scope);
  const wire = JSON.stringify({ tools: tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })) });
  const catalog = registry.getToolCatalogForScope(scope).filter((entry) => entry.source === "builtin");
  const catalogText = catalog.map((entry) => `- **${entry.name}**: ${entry.description}`).join("\n");
  // Source 5 lists every loaded tool with its description (plus browser guidance while a browser tool is loaded).
  const promptToolSection = builder.getSourceSizeBreakdown(scope).sources.find((source) => source.id === 5);
  if (!promptToolSection) throw new Error("bench: the system prompt has no tool listing (source 5)");
  rows.push({
    state: name,
    loadedTools: tools.length,
    toolBytes: Buffer.byteLength(wire, "utf8"),
    toolTokens: estimateTokens(wire),
    deferredBuiltins: catalog.map((entry) => entry.name),
    catalogTokens: catalogText.length === 0 ? 0 : estimateTokens(catalogText),
    promptToolSectionChars: promptToolSection.chars,
    promptToolSectionTokens: promptToolSection.estTokens,
  });
}
rmSync(scratch, { recursive: true, force: true });

if (json) {
  console.log(JSON.stringify(rows, null, 2));
} else {
  console.log("| state | loaded tools | tools array bytes | tools array tokens | system-prompt tool list tokens | deferred builtins | catalog tokens |");
  console.log("|---|---|---|---|---|---|---|");
  for (const row of rows) {
    console.log(`| ${row.state} | ${row.loadedTools} | ${row.toolBytes} | ${row.toolTokens} | ${row.promptToolSectionTokens} | ${row.deferredBuiltins.join(", ") || "-"} | ${row.catalogTokens} |`);
  }
}
