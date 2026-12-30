import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useConfigurationOwner as registerConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { setFixtureOwner } from "../../__tests__/support/fixture-owner.js";
import { useTempPaths as registerTempPaths } from "../../__tests__/test-helpers.js";
import { _resetAveHomePrivacyForTest, ensureAveHomePrivate, requireAveHomeEffectSeal, setAveHomePrivacyAtBoot, setAveHomeConfigurationRefusedAtBoot } from "../ave-home.js";
import { migrateAveHomeConfiguration } from "../ave-home-configuration.js";
import { setAveHomeConfigurationOwner, withAveHomeConfigurationWrite, writeOwnerConfigurationFile } from "../ave-home-configuration-access.js";
import { commitConfigurationRename, type WindowsConfigurationRename } from "../ave-home-configuration-rename.js";
import * as transport from "../windows-boot-path-facts.js";

registerConfigurationOwner();
const homes = registerTempPaths("ave-config-rename-", ".ave");

function fixture() {
  const home = homes();
  setFixtureOwner(dirname(home));
  vi.stubEnv("AVE_HOME", home);
  const privacy = ensureAveHomePrivate(home);
  expect(privacy.enforcement).toBe("win32-dacl");
  migrateAveHomeConfiguration(home);
  setAveHomePrivacyAtBoot(privacy);
  requireAveHomeEffectSeal();
  const target = join(home, "config", "settings.json");
  const before = readFileSync(target, "utf8");
  const save = () => withAveHomeConfigurationWrite(join(home, "settings.json"), path => writeOwnerConfigurationFile(path, "changed", 0o600));
  vi.spyOn(transport, "getWindowsPathFactsWorkerEntry").mockReturnValue("test-worker");
  const dispatch = vi.spyOn(transport, "renameWindowsConfiguration").mockImplementation(async input => commitConfigurationRename(input));
  return { home, target, before, save, dispatch };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetAveHomePrivacyForTest();
});

describe.runIf(process.platform === "win32")("sealed configuration commits", () => {
  it("checks and commits in the real path worker without a main-thread wait", async () => {
    const { home, save, dispatch, target } = fixture();
    dispatch.mockRestore();
    const worker = join(dirname(home), "rename-worker.mjs");
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm/api"));
    const source = new URL("../../main/windows-boot-path-facts-worker-main.ts", import.meta.url);
    writeFileSync(worker, `import {register} from ${JSON.stringify(tsx.href)}; register(); await import(${JSON.stringify(source.href)});`);
    vi.mocked(transport.getWindowsPathFactsWorkerEntry).mockReturnValue(worker);
    const invoke = vi.spyOn(transport, "renameWindowsConfiguration");
    vi.stubEnv("TSX_DISABLE_CACHE", "1");
    const wait = vi.spyOn(Atomics, "wait");
    await save();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
    expect(readFileSync(target, "utf8")).toBe("changed");
  });

  it("commits the verified descriptor only once", async () => {
    const { target, save, dispatch } = fixture();
    await save();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(readFileSync(target, "utf8")).toBe("changed");
    const [request] = dispatch.mock.calls[0] ?? [];
    if (!request) throw new Error("No rename");
    expect(Atomics.load(request.claim, 0)).toBe(3);
    expect(() => commitConfigurationRename(request)).toThrow();
  });

  it.each(["owner", "refused", "stage", "target", "directory", "timeout"])("denies a changed %s", async change => {
    const { target, before, save, dispatch, home } = fixture();
    let stateBeforeCommit: number | undefined;
    dispatch.mockImplementation(async input => {
      await Promise.resolve();
      if (change === "owner") setAveHomeConfigurationOwner(undefined);
      if (change === "refused") setAveHomeConfigurationRefusedAtBoot(home);
      if (change === "stage") writeFileSync(input.stagePath, "altered");
      if (change === "directory") {
        renameSync(dirname(target), join(home, "previous"));
        mkdirSync(dirname(target));
        writeFileSync(target, "replacement");
      }
      if (change === "target") {
        renameSync(target, `${target}.old`);
        writeFileSync(target, "replacement");
      }
      stateBeforeCommit = Atomics.load(input.claim, 0);
      commitConfigurationRename(change === "timeout" ? { ...input, deadline: 0 } : input);
    });
    await expect(save()).rejects.toThrow();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(stateBeforeCommit).toBe(change === "owner" || change === "refused" ? 2 : 0);
    expect(readFileSync(target, "utf8")).toBe(change === "target" || change === "directory" ? "replacement" : before);
  });

  it("revalidates using a fresh claim only after a confirmed sharing violation", async () => {
    const { target, save, dispatch } = fixture();
    const ffi = createRequire(import.meta.url)("koffi") as typeof import("koffi");
    const kernel = ffi.load("kernel32.dll");
    const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)");
    const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
    dispatch.mockImplementationOnce(async input => {
      const held = open(target, 0x80, 3, null, 3, 0x00200000, 0);
      expect(BigInt(held)).not.toBe(-1n);
      try { commitConfigurationRename(input); }
      finally { close(held); }
    });
    await save();
    expect(dispatch.mock.calls.map(([request]) => Atomics.load(request.claim, 0))).toEqual([4, 3]);
    expect(readFileSync(target, "utf8")).toBe("changed");
  });

  it.each(["success", "claimed", "preflight"])("never replays after transport loss at %s", async phase => {
    const { target, before, save, dispatch } = fixture();
    dispatch.mockImplementation(async (input: WindowsConfigurationRename) => {
      if (phase === "success") commitConfigurationRename(input);
      if (phase === "claimed") Atomics.store(input.claim, 0, 1);
      throw Object.assign(new Error("worker exited"), { code: "EBUSY" });
    });
    if (phase === "success") await save();
    else await expect(save()).rejects.toThrow();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(readFileSync(target, "utf8")).toBe(phase === "success" ? "changed" : before);
  });
});
