import { join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { useTempPaths as registerTempPaths } from "../../__tests__/test-helpers.js";
import {
  _resetAveHomePrivacyForTest, assertAveHomeAuthorityEffect, assertAveHomePrivacyForConfinement, AVE_HOME_PROTECTED_DIRECTORIES,
  aveHome, ensureAveHomePrivate, ensureAveHomePrivateAtBoot, getWindowsDesktopHomeSeal, isAveHomePrivacyVerifiedAtBoot,
  setAveHomePrivacyAtBoot, WindowsAveHomeDaclRefusedError,
} from "../ave-home.js";
import * as facts from "../windows-path-facts.js";
import * as protection from "../windows-home-protection.js";
import { windowsPathKindHelperUnavailable } from "../windows-paths/path-kind-errors.js";

vi.mock("../sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());

const home = registerTempPaths("ave-home-boot-", ".ave");
beforeAll(() => { configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }); });
beforeEach(() => { vi.stubEnv("AVE_HOME", home()); });
afterEach(() => {
  vi.restoreAllMocks();
  _resetAveHomePrivacyForTest();
  vi.unstubAllEnvs();
});

it.skipIf(process.platform === "win32")("keeps POSIX protection local", async () => {
  const read = vi.spyOn(facts, "readWindowsBootDacls");
  expect(await ensureAveHomePrivateAtBoot()).toEqual(ensureAveHomePrivate());
  expect(read).not.toHaveBeenCalled();
});

describe.runIf(process.platform === "win32")("Windows boot protection read-back", () => {
  it("keeps writes and confinement closed while replacing a seal and reads root, boundaries and workspace in order", async () => {
    const dir = aveHome();
    const initial = ensureAveHomePrivate();
    expect(initial.enforcement).toBe("win32-dacl");
    setAveHomePrivacyAtBoot(initial);
    const write = vi.spyOn(protection, "protectWindowsHome");
    const read = vi.spyOn(facts, "readWindowsBootDacls");
    const sync = vi.spyOn(facts, "readWindowsDacls");
    const steps: string[] = [];
    const timing = (step: string) => { steps.push(step); };

    const checking = ensureAveHomePrivateAtBoot(timing);
    expect(write).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(1);
    expect(isAveHomePrivacyVerifiedAtBoot()).toBe(false);
    expect(getWindowsDesktopHomeSeal()).toBeUndefined();
    expect(() => assertAveHomeAuthorityEffect(dir, dir)).toThrow(WindowsAveHomeDaclRefusedError);
    expect(() => assertAveHomePrivacyForConfinement()).toThrow("not established");

    const privacy = await checking;
    expect(privacy).toMatchObject({ enforcement: "win32-dacl", home: dir });
    expect(isAveHomePrivacyVerifiedAtBoot()).toBe(false);
    expect(read.mock.calls).toEqual([
      [[dir], { access: true, onSpawnTiming: timing }],
      [AVE_HOME_PROTECTED_DIRECTORIES.map(name => join(dir, name)), { onSpawnTiming: timing }],
      [[join(dir, "workspace")], { onSpawnTiming: timing }],
    ]);
    expect(sync).not.toHaveBeenCalled();
    const stages = ["protect", "read-root", "read-boundaries", "read-workspace", "verify"];
    expect(steps.filter(step => stages.includes(step))).toEqual(stages);
    setAveHomePrivacyAtBoot(privacy);
    expect(isAveHomePrivacyVerifiedAtBoot()).toBe(true);
    expect(() => assertAveHomePrivacyForConfinement()).not.toThrow();
  });

  it.each(["missing", "fileId", "changeTime", "helper"] as const)("rejects %s failure at the final workspace read", async fault => {
    const original = facts.readWindowsBootDacls;
    const sync = vi.spyOn(facts, "readWindowsDacls");
    const read = vi.spyOn(facts, "readWindowsBootDacls").mockImplementation(async (paths, options) => {
      if (paths[0] !== join(aveHome(), "workspace")) return original(paths, options);
      if (fault === "helper") throw windowsPathKindHelperUnavailable("workspace helper failed");
      if (fault === "missing") return [];
      const rows = await original(paths, options);
      return rows.map(row => ({ ...row, ancestors: row.ancestors.map(parent => ({ ...parent, [fault]: "changed" })) }));
    });
    const steps: string[] = [];
    const privacy = await ensureAveHomePrivateAtBoot(step => steps.push(step));
    expect(privacy).toMatchObject({ enforcement: "none", failedPath: aveHome(),
      category: fault === "helper" ? "helper-unavailable" : "read-back-failed" });
    expect(read).toHaveBeenCalledTimes(3);
    expect(sync).not.toHaveBeenCalled();
    expect(steps).toContain("read-workspace");
    expect(isAveHomePrivacyVerifiedAtBoot()).toBe(false);
  });

  it("preserves repair notices and cleanup warnings through all reads", async () => {
    const original = protection.protectWindowsHome;
    vi.spyOn(protection, "protectWindowsHome").mockImplementation((paths, timing) =>
      original(paths, timing).map((row, index) => index === 1 ? { ...row, repaired: true, cleanupWarnings: ["cleanup warning"] } : row));
    expect(await ensureAveHomePrivateAtBoot()).toMatchObject({
      enforcement: "win32-dacl",
      repairs: expect.arrayContaining([join(aveHome(), "secrets")]),
      diagnostics: expect.arrayContaining(["cleanup warning"]),
    });
  });

  it("keeps helper failure distinct and never retries the write or falls back to synchronous reads", async () => {
    const write = vi.spyOn(protection, "protectWindowsHome");
    const read = vi.spyOn(facts, "readWindowsBootDacls").mockRejectedValueOnce(windowsPathKindHelperUnavailable("helper failure"));
    const sync = vi.spyOn(facts, "readWindowsDacls");
    const steps: string[] = [];
    const privacy = await ensureAveHomePrivateAtBoot(step => steps.push(step));
    expect(privacy).toMatchObject({ enforcement: "none", category: "helper-unavailable", failedPath: aveHome() });
    expect(steps).toContain("read-root");
    expect(steps).not.toContain("read-boundaries");
    expect(read).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
    expect(sync).not.toHaveBeenCalled();
  });

  it.each(["partial", "fileId", "changeTime"] as const)("refuses %s drift in the boundary reply", async field => {
    const original = facts.readWindowsBootDacls;
    const read = vi.spyOn(facts, "readWindowsBootDacls").mockImplementation(async (paths, options) => {
      const rows = await original(paths, options);
      if (options?.access) return rows;
      if (field === "partial") return rows.slice(1);
      return rows.map((row, i) => i ? row : { ...row, ancestors: row.ancestors.map(parent => ({ ...parent, [field]: "changed" })) });
    });
    expect(await ensureAveHomePrivateAtBoot()).toMatchObject({ enforcement: "none", category: "read-back-failed" });
    expect(read).toHaveBeenCalledTimes(2);
    expect(isAveHomePrivacyVerifiedAtBoot()).toBe(false);
  });

  it("does not grant writes to a replacement home while verification is pending", async () => {
    const checking = ensureAveHomePrivateAtBoot();
    vi.stubEnv("AVE_HOME", home());
    expect(() => assertAveHomeAuthorityEffect(aveHome(), aveHome())).toThrow(WindowsAveHomeDaclRefusedError);
    await expect(checking).rejects.toThrow("Home changed during boot verification");
    expect(isAveHomePrivacyVerifiedAtBoot()).toBe(false);
  });

  it("discards a completed check if another seal was published while waiting", async () => {
    const checking = ensureAveHomePrivateAtBoot();
    setAveHomePrivacyAtBoot({ enforcement: "none", home: aveHome(), reason: "superseded", category: "helper-unavailable" });
    await expect(checking).rejects.toThrow("Home changed during boot verification");
    expect(isAveHomePrivacyVerifiedAtBoot()).toBe(false);
  });
});
