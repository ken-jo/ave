// Time in the main process to answer the reads that opening the marketplace page and the plugin list make.
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The repository has no Bun types; these are the parts used here.
declare const Bun: {
  Glob: new (pattern: string) => { scan(options: { cwd: string }): AsyncIterable<string> };
  plugin(options: { name: string; setup(build: { module(name: string, load: () => { loader: "object"; exports: object }): void }): void }): void;
};

const home = mkdtempSync(join(tmpdir(), "ave-bench-extensions-"));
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

const { registerPluginsHandlers } = await import("../../src/ipc/domains/plugins.js");
const { registerGitMarketplaceHandlers } = await import("../../src/ipc/domains/git-marketplace.js");
const { registerMarketplaceContentHandlers } = await import("../../src/ipc/domains/marketplace-content.js");
const { CHANNELS } = await import("../../src/contract/app-contract.js");

const event = { sender: { id: 1 }, senderFrame: { url: "file:///bench/index.html" } };
const text = "Reads the project's issues and pull requests, and writes a short summary of what changed.";
// A person with many plugins: 40 installed, 300 packages offered by three sources, 20 servers.
const cards = Array.from({ length: 40 }, (_, index) => ({
  id: `com.example.plugin-${index}`, name: `Plugin ${index}`, description: text, sampleTools: ["issue_list", "issue_read"],
  tools: Array.from({ length: 12 }, (_tool, tool) => `plugin_${index}_tool_${tool}`), capabilities: ["network", "storage"],
  toolDescriptions: Object.fromEntries(Array.from({ length: 12 }, (_tool, tool) => [`plugin_${index}_tool_${tool}`, text])),
  loadStatus: "loaded", active: true, runtimeLoaded: true, version: "1.2.3", icon: undefined,
  configSchema: { properties: Object.fromEntries(Array.from({ length: 6 }, (_key, key) => [`option${key}`, { type: "string", description: text }])) },
}));
const entries = Array.from({ length: 300 }, (_, index) => ({
  key: { sourceId: `source-${index % 3}`, kind: "plugin", name: `package-${index}` }, sourceOrigin: "official", sourceLabel: "Example marketplace",
  displayName: `Package ${index}`, description: text, keywords: ["issues", "review"], required: false, runsCode: true, sourceBadges: [],
  state: { state: "available", version: "1.2.3" },
}));
const servers = Array.from({ length: 20 }, (_, index) => ({ id: `server-${index}`, status: "connected", toolCount: 12, transport: "stdio" }));
const service = {
  listSources: () => Array.from({ length: 3 }, (_, index) => ({ id: `source-${index}`, label: "Example marketplace", url: "https://git.example.com/marketplace.git", enabled: true })),
  catalog: () => ({ entries, counts: { plugin: 300 }, sourceCount: 3, syncedAt: "2026-01-01T00:00:00.000Z" }),
};
const deps = {
  pluginRuntime: {
    subscribePluginStateChange: () => () => {}, listUiExtensions: () => [], listPluginCards: () => cards, listPluginIds: () => cards.map(card => card.id),
  },
  pluginBundleLifecycle: { listContributionTrust: () => [], listRoutineTemplates: () => [] },
  toolRegistry: { getModelVisibleTools: () => [] }, mcpManager: { listServers: () => servers, getConfigs: async () => servers },
  settingsService: { onChanged() {}, get: () => ({}) }, getMainWindow: () => null, getAppWindows: () => [],
} as never;
const content = registerMarketplaceContentHandlers(deps, undefined, async () => ({
  service: { installed: () => ({ broken: [], fonts: [], routineTemplates: [] }) }, store: { lifecycle: () => [], hasRecoveryHold: () => false }, mcpDiagnostics: () => [],
}) as never);
registerGitMarketplaceHandlers(deps, content, async () => ({ service: service as never, close: async () => {} }), async () => {}, home, new AbortController());
registerPluginsHandlers(deps);
async function call(channel: string, ...args: unknown[]) {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler for ${channel}`);
  const result = await handler(event, ...args) as { ok?: boolean } | null;
  if (result?.ok === false) throw new Error(`${channel}: ${JSON.stringify(result)}`);
  return result;
}

const pluginList = () => Promise.all([
  call(CHANNELS.plugins.cards), call(CHANNELS.plugins.uiList), call(CHANNELS.plugins.contributionTrustList), call(CHANNELS.mcp.servers), call(CHANNELS.mcp.configGet),
]);
const marketplacePage = () => Promise.all([
  call(CHANNELS.gitMarketplace.sourcesList), call(CHANNELS.gitMarketplace.catalogList, {}), call(CHANNELS.marketplaceContent.installed), call(CHANNELS.plugins.cards),
]);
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
const result = {
  item: "extension-pages", cardBytes: JSON.stringify(cards).length, catalogBytes: JSON.stringify(entries).length,
  openPluginList: await measure(pluginList), openMarketplacePage: await measure(marketplacePage),
};
console.log(process.argv.includes("--json") ? JSON.stringify(result) : result);
rmSync(home, { recursive: true, force: true });
process.exit(0);
