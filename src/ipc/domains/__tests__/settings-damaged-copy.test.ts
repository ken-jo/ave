import { useConfigurationOwner } from "../../../__tests__/support/configuration-owner.js";

// biome-ignore lint/correctness/useHookAtTopLevel: This helper registers the module-wide configuration fixture.
useConfigurationOwner();

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsService } from "../../../data/settings-store.js";
import { settingsFilePath } from "../../../data/settings-file-path.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import { foreignFrameEvent } from "../../../__tests__/test-helpers.js";
import { makeAppIpcInvoker } from "./test-helpers.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const showItemInFolder = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({
  ipcMain: { handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler)) },
  shell: { showItemInFolder },
}));
const invoke = makeAppIpcInvoker(handlers);
const { takeDamagedCopyNotice, revealDamagedCopy } = CHANNELS.settings;
let directory: string;

/** A start of Ave: it reads the file, and saves its settings once while it starts. */
async function start() {
  handlers.clear();
  const settingsService = new SettingsService({
    userDataPath: directory, encryption: unavailableSecretEncryption, sealLegacyMarketplace: true, systemLocale: "ko-KR",
  });
  await settingsService.patch({ features: { osToolSandbox: true } });
  const { registerSettingsHandlers } = await import("../settings.js");
  registerSettingsHandlers({ settingsService, getAppWindows: () => [] } as never);
  return settingsService;
}

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "settings-damaged-")); });
afterEach(async () => { vi.clearAllMocks(); await cleanupTmpDir(directory); });

describe("a start with a damaged settings file", () => {
  it.each([
    ["cut in half", '{"appearance":{"language":"ko"'],
    ["not JSON", "settings"],
    ["empty", ""],
    ["a list", "[]"],
  ])("tells it once and shows the kept file (%s)", async (_name, damaged) => {
    writeFileSync(settingsFilePath(directory), damaged);
    await start();
    expect(await invoke(takeDamagedCopyNotice)).toBe(true);
    expect(await invoke(takeDamagedCopyNotice)).toBe(false);

    await invoke(revealDamagedCopy);
    expect(showItemInFolder).toHaveBeenCalledOnce();
    const kept = showItemInFolder.mock.calls[0]?.[0] as string;
    expect(kept).toMatch(/ave-settings\.json\.corrupt-.+\.bak$/);
    expect(readFileSync(kept, "utf8")).toBe(damaged);

    // The next start reads good settings and says nothing, although the kept file is still there.
    await start();
    expect(await invoke(takeDamagedCopyNotice)).toBe(false);
    expect(existsSync(kept)).toBe(true);
  });

  it("comes up in the system language, as a first start does", async () => {
    writeFileSync(settingsFilePath(directory), "[]");
    expect((await start()).get("appearance").language).toBe("ko");
  });

  it("says nothing on a first start, or when one field had a wrong shape", async () => {
    await start();
    expect(await invoke(takeDamagedCopyNotice)).toBe(false);
    writeFileSync(settingsFilePath(directory), JSON.stringify({ appearance: 7 }));
    await start();
    expect(await invoke(takeDamagedCopyNotice)).toBe(false);
    await invoke(revealDamagedCopy);
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  it("answers only the host's own page", async () => {
    writeFileSync(settingsFilePath(directory), "[]");
    await start();
    const foreign = foreignFrameEvent("https://example.com/");
    expect(await handlers.get(revealDamagedCopy)?.(foreign)).toMatchObject({ error: "unauthorized-frame" });
    expect(await handlers.get(takeDamagedCopyNotice)?.(foreign)).toMatchObject({ error: "unauthorized-frame" });
    expect(showItemInFolder).not.toHaveBeenCalled();
    expect(await invoke(takeDamagedCopyNotice)).toBe(true);
  });
});
