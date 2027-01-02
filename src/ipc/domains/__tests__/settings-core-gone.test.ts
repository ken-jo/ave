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
import { desktopCalls } from "../../../boot/desktop-loopback.js";
import { PERMISSIONS } from "../../../shared/ipc-channels.js";
import { makeAppIpcInvoker } from "./test-helpers.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: { handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler)) },
}));
const invoke = makeAppIpcInvoker(handlers);
let directory: string;
let settingsService: SettingsService;
const setModePersist = vi.fn();

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "settings-core-gone-"));
  settingsService = new SettingsService({ userDataPath: directory, encryption: unavailableSecretEncryption });
  const deps = {
    settingsService, conversationLoop: { refreshProvider: vi.fn(), permissionManager: { getMode: () => "strict", setModePersist } },
    getMainWindow: () => null, getAppWindows: () => [], singleHopNetworkFetch: vi.fn(),
  } as never;
  (await import("../settings.js")).registerSettingsHandlers(deps);
  (await import("../permissions.js")).registerPermissionsHandlers(deps);
});
afterEach(async () => { handlers.clear(); await cleanupTmpDir(directory); });

// A closed connection stays closed, so this file holds only this case.
describe("settings and permissions once the core is gone", () => {
  it("fail instead of answering from main, and change nothing", async () => {
    await invoke(CHANNELS.settings.update, { appearance: { zoomLevel: 2 } });
    desktopCalls.close("main");
    const intent = { inputOrigin: "user-keyboard", userActivation: true };
    await expect(invoke(CHANNELS.settings.update, { appearance: { zoomLevel: 3 } })).rejects.toThrow();
    await expect(invoke(CHANNELS.settings.get)).rejects.toThrow();
    await expect(invoke(PERMISSIONS.getMode)).rejects.toThrow();
    await expect(invoke(PERMISSIONS.setMode, { mode: "auto", intent })).rejects.toThrow();
    expect(settingsService.get("appearance").zoomLevel).toBe(2);
    expect(setModePersist).not.toHaveBeenCalled();
  });
});
