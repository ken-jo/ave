import { usePreparedConfigurationHome } from "../../../__tests__/support/configuration-owner.js";

// biome-ignore lint/correctness/useHookAtTopLevel: This helper registers the module-wide configuration fixture.
usePreparedConfigurationHome();

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsService } from "../../../data/settings-store.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import { LoopbackTransport } from "../../../core-protocol/loopback-transport.js";
import { isolatedAppFrameEvent } from "../../../__tests__/test-helpers.js";
import { makeAppIpcInvoker } from "./test-helpers.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: { handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler)) },
}));
const invoke = makeAppIpcInvoker(handlers);
let directory: string;
let settingsService: SettingsService;
const saved = () => new SettingsService({ userDataPath: directory, encryption: unavailableSecretEncryption }).getAll();

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "settings-protocol-"));
  settingsService = new SettingsService({ userDataPath: directory, encryption: unavailableSecretEncryption });
  const { registerSettingsHandlers } = await import("../settings.js");
  registerSettingsHandlers({
    settingsService, conversationLoop: { refreshProvider: vi.fn() }, getAppWindows: () => [], singleHopNetworkFetch: vi.fn(),
  } as never);
});
afterEach(async () => { vi.restoreAllMocks(); handlers.clear(); await cleanupTmpDir(directory); });

describe("saving settings through the core", () => {
  it("keeps both of two settings saved at once, in different sections and in one", async () => {
    const replies = await Promise.all([
      invoke(CHANNELS.settings.update, { appearance: { zoomLevel: 2 } }),
      invoke(CHANNELS.settings.update, { system: { sidebarWidth: 300 } }),
      invoke(CHANNELS.settings.update, { system: { sidePanelWidth: 500 } }),
    ]);
    for (const reply of replies) expect(reply).toHaveProperty("activeChatModel");
    expect(saved()).toMatchObject({ appearance: { zoomLevel: 2 }, system: { sidebarWidth: 300, sidePanelWidth: 500 } });
  });

  it("clears what the window clears", async () => {
    const vertex = () => saved().llm.vendors["vertex-ai"];
    await invoke(CHANNELS.settings.update, { llm: { vendors: { "vertex-ai": { vertexProject: "project-1", vertexLocation: "us-central1" } } } });
    expect(vertex()).toMatchObject({ vertexProject: "project-1", vertexLocation: "us-central1" });
    await invoke(CHANNELS.settings.update, { llm: { vendors: { "vertex-ai": { vertexProject: undefined } } } });
    expect(vertex()?.vertexProject).toBeUndefined();
    expect(vertex()?.vertexLocation).toBe("us-central1");
  });

  it("refuses to clear what is not a clearable setting, and saves none of that patch", async () => {
    expect(await invoke(CHANNELS.settings.update, { appearance: { zoomLevel: 3 }, features: { osToolSandbox: undefined } })).toEqual({ ok: false, error: "invalid-input" });
    expect(settingsService.get("appearance").zoomLevel).not.toBe(3);
  });

  it("lets a key cross once, on its way to be saved, and never back", async () => {
    const key = "synthetic-credential-value";
    const setSecret = vi.spyOn(settingsService, "setSecret").mockResolvedValue(undefined);
    vi.spyOn(settingsService, "hasStoredSecret").mockResolvedValue(true);
    const frames = vi.spyOn(LoopbackTransport.prototype, "send");
    const carrying = () => frames.mock.calls.filter(([frame]) => String(frame).includes(key)).length;

    expect(await invoke(CHANNELS.settings.setApiKey, "openai", key)).toEqual({ ok: true });
    expect(setSecret).toHaveBeenCalledWith("llm.apiKey.openai", key);
    expect(carrying()).toBe(1);
    expect(await invoke(CHANNELS.settings.hasApiKey, "openai")).toBe(true);
    await invoke(CHANNELS.settings.get);
    expect(carrying()).toBe(1);
  });
});

it("every settings channel refuses a foreign frame before anything reaches the core", async () => {
  const frames = vi.spyOn(LoopbackTransport.prototype, "send");
  try {
    expect(handlers.size).toBeGreaterThan(25);
    for (const [channel, handler] of handlers) {
      expect(await handler(isolatedAppFrameEvent(), "claude", "value"), channel).toMatchObject({ error: "unauthorized-frame" });
    }
    expect(frames).not.toHaveBeenCalled();
  } finally { frames.mockRestore(); }
});
