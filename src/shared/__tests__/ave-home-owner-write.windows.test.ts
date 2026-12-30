import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useConfigurationOwner as registerConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { setFixtureOwner } from "../../__tests__/support/fixture-owner.js";
import { useTempPaths as registerTempPaths } from "../../__tests__/test-helpers.js";
import { _resetAveHomePrivacyForTest, ensureAveHomePrivate, setAveHomeConfigurationRefusedAtBoot } from "../ave-home.js";
import { migrateAveHomeConfiguration } from "../ave-home-configuration.js";
import {
  AveHomeConfigurationNotOwnerError, replaceOwnerConfigurationFileIf, setAveHomeConfigurationOwner,
  withAveHomeConfigurationWrite, writeOwnerConfigurationFile,
} from "../ave-home-configuration-access.js";
import * as facts from "../windows-path-facts.js";

vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));

registerConfigurationOwner();
const homes = registerTempPaths("ave-config-owner-", ".ave");

function fixture() {
  const home = homes();
  setFixtureOwner(dirname(home));
  vi.stubEnv("AVE_HOME", home);
  expect(ensureAveHomePrivate(home).enforcement).toBe("win32-dacl");
  migrateAveHomeConfiguration(home);
  const directory = join(home, "config");
  const target = join(directory, "settings.json");
  const request = join(home, "settings.json");
  return { home, directory, target, request, before: fs.readFileSync(target, "utf8") };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetAveHomePrivacyForTest();
});

describe.runIf(process.platform === "win32")("configuration owner write boundary", () => {
  it("inspects a cold boundary asynchronously, reuses verified handles and renames in the admitting turn", async ({ skip }) => {
    const { home, directory, request, target } = fixture();
    const [row] = facts.pinWindowsPaths([directory]);
    if (!row || [row, ...row.ancestors].some(component => component.fileSystemName !== "NTFS")) return skip();
    const inspect = vi.spyOn(facts, "readWindowsBootDacls");
    const synchronous = vi.spyOn(facts, "readWindowsDacls");
    const rename = fs.renameSync;
    const events: string[] = [];
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === target) events.push("rename");
      rename(from, to);
    });
    const save = (value: number) => withAveHomeConfigurationWrite(request, async path =>
      replaceOwnerConfigurationFileIf(path, JSON.stringify({ value }), () => {
        events.push("current");
        queueMicrotask(() => events.push("yield"));
        return true;
      }, 0o600));
    expect(await save(1)).toBe(true);
    expect(await save(2)).toBe(true);
    const checks = ([paths]: [readonly string[], ...unknown[]]) => paths[0] === home && paths[1] === directory;
    expect(inspect.mock.calls.filter(checks)).toHaveLength(1);
    expect(synchronous.mock.calls.filter(checks)).toHaveLength(0);
    expect(events).toEqual(["current", "rename", "yield", "current", "rename", "yield"]);
    expect(fs.readFileSync(target, "utf8")).toBe('{"value":2}');
  });

  it.each(["replacement owner", "refused home"])("never admits the delayed inspection after a %s", async change => {
    const { home, request, target, before } = fixture();
    const read = facts.readWindowsBootDacls;
    vi.spyOn(facts, "readWindowsBootDacls").mockImplementationOnce(async (...args) => {
      const result = await read(...args);
      if (change === "replacement owner") setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
      else setAveHomeConfigurationRefusedAtBoot(home);
      return result;
    });
    const write = vi.fn(async (path: string) => writeOwnerConfigurationFile(path, "changed", 0o600));
    await expect(withAveHomeConfigurationWrite(request, write)).rejects.toThrow();
    expect(write).not.toHaveBeenCalled();
    expect(fs.readFileSync(target, "utf8")).toBe(before);
  });

  it("does not transfer a pending rename to a new lock holder", async () => {
    const { request, target, before } = fixture();
    const rename = fs.renameSync;
    let attempts = 0;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === target && ++attempts === 1) {
        queueMicrotask(() => setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true }));
        throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
      }
      rename(from, to);
    });
    await expect(withAveHomeConfigurationWrite(request, async path =>
      writeOwnerConfigurationFile(path, "changed", 0o600))).rejects.toBeInstanceOf(AveHomeConfigurationNotOwnerError);
    expect(attempts).toBe(1);
    expect(fs.readFileSync(target, "utf8")).toBe(before);
  });

  it("rejects work detached from a finished owner callback even under the same host lock", async () => {
    const { request, target, before } = fixture();
    let resume!: () => void;
    const wait = new Promise<void>(resolve => { resume = resolve; });
    let detached!: Promise<void>;
    await withAveHomeConfigurationWrite(request, async path => {
      detached = wait.then(() => writeOwnerConfigurationFile(path, "changed", 0o600));
    });
    resume();
    await expect(detached).rejects.toBeInstanceOf(AveHomeConfigurationNotOwnerError);
    expect(fs.readFileSync(target, "utf8")).toBe(before);
  });
});
