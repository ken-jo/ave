import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { settingsFilePath } from "../../data/settings-file-path.js";
import { openSettings } from "../open-settings.js";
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
  });
});
