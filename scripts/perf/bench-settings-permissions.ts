// Time in the main process to save one setting, and to answer the reads the permission page makes when it opens.
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The repository has no Bun types; these are the parts used here.
declare const Bun: {
  Glob: new (pattern: string) => { scan(options: { cwd: string }): AsyncIterable<string> };
  plugin(options: { name: string; setup(build: { module(name: string, load: () => { loader: "object"; exports: object }): void }): void }): void;
};

const home = mkdtempSync(join(tmpdir(), "ave-bench-settings-"));
process.env.AVE_HOME = home;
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
  session: { defaultSession: { resolveProxy: async () => "DIRECT" } },
});
Bun.plugin({
  name: "electron-stub",
  setup(build) {
    build.module("electron", () => ({ loader: "object", exports: electron }));
  },
});

const { SettingsService } = await import("../../src/data/settings-store.js");
const { attachApprovalSurface } = await import("../../src/main/approval-surfaces.js");
const { registerSettingsHandlers } = await import("../../src/ipc/domains/settings.js");
const { registerPermissionsHandlers } = await import("../../src/ipc/domains/permissions.js");
const { PERMISSIONS } = await import("../../src/shared/ipc-channels.js");
const { CHANNELS } = await import("../../src/contract/app-contract.js");

const frame = { url: "file:///bench/index.html" };
const contents = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false, send() {} });
const window = { id: 1, webContents: contents, isDestroyed: () => false };
attachApprovalSurface(contents as never, 1);
const event = { sender: contents, senderFrame: frame };
const settingsService = new SettingsService({ userDataPath: home, encryption: { getSelectedStorageBackend: () => "keychain", isAsyncEncryptionAvailable: async () => false } as never });
// Six providers with 200 models each: a large saved catalogue.
await settingsService.patch({ llm: { modelListCache: Object.fromEntries(["openai", "claude", "gemini", "copilot", "openai-compatible", "azure-foundry"].map(vendor => [vendor, {
  vendor, endpoint: "https://models.example.com/v1/models", fetchedAt: "2026-01-01T00:00:00.000Z", models: Array.from({ length: 200 }, (_, index) => `${vendor}-model-${index}`),
}])) } } as never);

const rules = Array.from({ length: 200 }, (_, index) => ({ pattern: `Bash(command-${index} *)`, action: "allow", scope: "user", source: "user" }));
const permissionManager = {
  getMode: () => "strict", listScopedRules: async () => ({ rules, errors: [] }), getRecentlyDenied: () => ({ list: async () => [] }),
  isReviewerDegradedToRule: () => false,
};
const deps = {
  settingsService, conversationLoop: { permissionManager, refreshProvider: async () => {} }, getMainWindow: () => window, getAppWindows: () => [window],
} as never;
registerSettingsHandlers(deps);
registerPermissionsHandlers(deps);
async function call(channel: string, ...args: unknown[]) {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler for ${channel}`);
  const result = await handler(event, ...args) as { ok?: boolean } | null;
  if (result?.ok === false) throw new Error(`${channel}: ${JSON.stringify(result)}`);
}

let zoom = 0;
const save = () => {
  zoom = zoom === 0 ? 1 : 0;
  return call(CHANNELS.settings.update, { appearance: { zoomLevel: zoom } });
};
const open = () => Promise.all([
  call(CHANNELS.settings.get), call(PERMISSIONS.getMode), call(PERMISSIONS.sandboxCapability), call(PERMISSIONS.listScopedRules),
  call(PERMISSIONS.policyGet), call(PERMISSIONS.dirDispatch, { rawArgs: "list" }), call(PERMISSIONS.reviewerDispatch, { rawArgs: "show" }),
  call(PERMISSIONS.recentlyDeniedList), call(PERMISSIONS.userApprovalList), call(PERMISSIONS.homeTrustReview),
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
  item: "settings-permissions", snapshotBytes: JSON.stringify(settingsService.getAll()).length,
  saveOneSetting: await measure(save), openPermissionPage: await measure(open),
};
console.log(process.argv.includes("--json") ? JSON.stringify(result) : result);
rmSync(home, { recursive: true, force: true });
process.exit(0);
