import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { foreignFrameEvent, hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { AGENT_SETUP_FILE_MAX_BYTES } from "../../../shared/agent-setup-file.js";
import { SETTINGS } from "../../../shared/ipc-channels.js";
import type { IpcDeps } from "../../types.js";
import { registerAgentSetupHandlers } from "../agent-setup.js";

type Handler = (...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
vi.mock("electron", () => ({ ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) } }));
const picked = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock("../../core-dialogs.js", () => ({ askSavePath: async () => picked.path, askPath: async () => picked.path }));

const folder = mkdtempSync(join(tmpdir(), "ave-agent-setup-"));
const file = join(folder, "setup.json");
const invoke = (channel: string, event: unknown = hostFrameEvent()) =>
  handlers.get(channel)?.(event, { intent: { inputOrigin: "user-keyboard", userActivation: true } });

const PRIVATE = ["sk-private-key", "person:secret", "private.example.test", "/Users/example", "2026-11-11", "llm.apiKey", "judge-of-permissions", "from-the-future"];
const route = { vendor: "openai-compatible", baseUrl: "https://person:secret@private.example.test/v1", credentialScope: "llm.apiKey.openai-compatible" };
const settings = {
  orchestrator: {
    mode: "by-task", raise: false, easy: { kind: "api", vendor: "openai-compatible", model: "/Users/example/models/light.gguf", route },
    judge: { vendor: "openai-compatible", model: "maker/judge", route, wire: "systemone" }, addedLater: "from-the-future",
  },
  safetyFilter: { on: true, web: true, extensions: false, hideFrom: 0.8, unchecked: "hide", judge: { vendor: "openai-compatible", model: "filter", route, wire: "systemone" } },
  decisionModels: [{ ref: { vendor: "openai-compatible", model: "maker/judge", route, wire: "systemone" }, consentedAt: "2026-11-11T00:00:00Z", resultsConsentedAt: "2026-11-11T00:00:00Z" }],
  permissions: { judge: { model: "judge-of-permissions" } },
  marketplace: { installedProviderPresets: [] },
  features: { idlePreferenceRefresh: true, idleMemoryConsolidation: false },
  llm: {
    apiKey: "sk-private-key", vendors: { "openai-compatible": { baseUrl: route.baseUrl, apiKey: "sk-private-key" } },
    compactionModelSelection: { vendor: "openai-compatible", model: "short", route: { ...route, marketplaceProviderPresetId: "maker.package" } },
    memoryManagerModelSelection: null,
  },
};

beforeEach(() => {
  handlers.clear();
  picked.path = file;
  rmSync(file, { force: true });
  registerAgentSetupHandlers({ settingsService: { get: (key: keyof typeof settings) => settings[key] } } as unknown as IpcDeps);
});
afterAll(() => { rmSync(folder, { recursive: true, force: true }); });

describe("the agent setup as a file", () => {
  it("holds names and switches, and nothing that is private to this computer", async () => {
    expect(await invoke(SETTINGS.agentSetupExport)).toEqual({ ok: true, saved: true, leftOut: 1 });
    const text = readFileSync(file, "utf8");
    for (const secret of PRIVATE) expect(text).not.toContain(secret);
    expect(JSON.parse(text)).toEqual({
      kind: "ave-agent-setup", version: 1,
      orchestrator: { mode: "by-task", raise: false, judge: { provider: "openai-compatible", model: "maker/judge" } },
      safetyFilter: { on: true, judge: { provider: "openai-compatible", model: "filter" }, web: true, extensions: false, hideFrom: 0.8, unchecked: "hide" },
      jobs: { compaction: { provider: "openai-compatible", model: "short", preset: "maker.package" }, memoryManager: null },
      idle: { preferenceRefresh: true, memoryConsolidation: false },
    });
  });

  it("comes back as it was written", async () => {
    await invoke(SETTINGS.agentSetupExport);
    const { kind: _kind, version: _version, ...setup } = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(await invoke(SETTINGS.agentSetupImport)).toEqual({ ok: true, setup });
  });

  it("is not read when it is larger than any setup, missing, or not picked", async () => {
    writeFileSync(file, `{"kind":"ave-agent-setup","version":1}${" ".repeat(AGENT_SETUP_FILE_MAX_BYTES)}`);
    expect(await invoke(SETTINGS.agentSetupImport)).toEqual({ ok: false, error: "agent-setup-invalid" });
    rmSync(file);
    expect(await invoke(SETTINGS.agentSetupImport)).toEqual({ ok: false, error: "agent-setup-read-failed" });
    picked.path = undefined;
    expect(await invoke(SETTINGS.agentSetupImport)).toEqual({ ok: true, setup: null });
    expect(await invoke(SETTINGS.agentSetupExport)).toMatchObject({ ok: true, saved: false });
  });

  it("says so when the place cannot be written", async () => {
    picked.path = join(folder, "gone", "setup.json");
    expect(await invoke(SETTINGS.agentSetupExport)).toEqual({ ok: false, error: "agent-setup-write-failed" });
  });

  it("is written and read for the app's own page only", async () => {
    await invoke(SETTINGS.agentSetupExport, foreignFrameEvent("https://evil.example.test"));
    expect(() => readFileSync(file)).toThrow();
  });
});
