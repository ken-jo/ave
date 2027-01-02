import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { settingsFilePath } from "../../data/settings-file-path.js";
import { settingsWereRead, unreadSettingsPath, whenSettingsRead } from "../../data/settings-read-state.js";
import { createWebSearchTool } from "../../tools/web-search.js";
import { openSettings, retryUnreadSettings } from "../open-settings.js";
import { holdUntilSettingsAreRead } from "../steps/network-fetch-setup.js";
import { unavailableSecretEncryption } from "../../__tests__/support/host-runtime.js";

const reads = vi.hoisted(() => ({ path: "", code: "EBUSY", failures: 0, failed: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = (...args: unknown[]): unknown => {
    if (args[0] === reads.path && reads.failures > 0) {
      reads.failures -= 1;
      reads.failed += 1;
      throw Object.assign(new Error("held by another program"), { code: reads.code });
    }
    return (actual.readFileSync as (...values: unknown[]) => unknown)(...args);
  };
  return { ...actual, default: { ...actual, readFileSync }, readFileSync };
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ave-settings-locked-"));
  vi.stubEnv("AVE_HOME", join(root, "home"));
  const path = settingsFilePath(join(root, "data"));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ features: { suggestedRepliesEnabled: false } }));
  Object.assign(reads, { path, code: "EBUSY", failures: 0, failed: 0 });
});
afterEach(async () => {
  vi.useRealTimers();
  settingsWereRead();
  vi.unstubAllEnvs();
  await cleanupTmpDir(root);
});

const open = () => openSettings({ userDataPath: join(root, "data"), systemLocale: "en", encryption: unavailableSecretEncryption });

describe("settings file held by another program at the start", () => {
  it.runIf(process.platform === "win32")("waits for the file instead of going on with defaults", async () => {
    reads.failures = 3;
    const settings = await open();
    expect(reads.failed).toBe(3);
    expect(settings.get("features")?.suggestedRepliesEnabled).toBe(false);
  });

  it.runIf(process.platform === "win32")("goes on after about a second when the file stays held", async () => {
    reads.failures = 1000;
    const started = Date.now();
    const settings = await open();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(reads.failed).toBe(7);
    await expect(settings.patch({ features: { suggestedRepliesEnabled: false } })).rejects.toThrow();
  });

  it("does not wait for a file that is damaged", async () => {
    writeFileSync(reads.path, "{ damaged");
    const started = Date.now();
    await open();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(unreadSettingsPath()).toBeUndefined();
  });

  it("sends no model request and no search, and starts nothing by itself, until the file is read", async () => {
    reads.failures = 1000;
    const settings = await open();
    expect(unreadSettingsPath()).toBe(reads.path);

    const send = vi.fn(async () => new Response("ok"));
    const providerFetch = holdUntilSettingsAreRead(() => send);
    await expect(providerFetch("vendor")("https://model.example")).rejects.toMatchObject({ code: "AVE_SETTINGS_NOT_READ" });
    const search = createWebSearchTool(settings, send);
    await expect(search.execute({ query: "x" }, {} as never)).rejects.toMatchObject({ code: "AVE_SETTINGS_NOT_READ" });
    expect(send).not.toHaveBeenCalled();

    const started = vi.fn();
    const changed = vi.fn();
    const tell = vi.fn();
    whenSettingsRead(started);
    settings.onChanged("features", changed);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stop = retryUnreadSettings(settings, tell);
    const before = reads.failed;
    await vi.advanceTimersByTimeAsync(30_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(reads.failed).toBe(before + 1));
    expect(started).not.toHaveBeenCalled();
    stop();

    reads.failures = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    retryUnreadSettings(settings, tell);
    await vi.advanceTimersByTimeAsync(30_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));
    expect(changed).toHaveBeenCalledTimes(1);
    expect(settings.get("features")?.suggestedRepliesEnabled).toBe(false);
    expect(tell.mock.lastCall).toEqual(["readAgain", reads.path]);
    await expect(providerFetch("vendor")("https://model.example")).resolves.toBeInstanceOf(Response);
    await settings.patch({ features: { onboardingCompleted: true } });
    expect(settings.get("features")).toMatchObject({ suggestedRepliesEnabled: false, onboardingCompleted: true });
  });
});
