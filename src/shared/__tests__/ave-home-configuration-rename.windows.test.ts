import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useConfigurationOwner as registerConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { setFixtureOwner } from "../../__tests__/support/fixture-owner.js";
import { useTempPaths as registerTempPaths } from "../../__tests__/test-helpers.js";
import { _resetAveHomePrivacyForTest, AVE_HOME_CONFIGURATION_MARKER, AVE_HOME_CONFIGURATION_MARKER_CONTENT, AVE_HOME_TRUST_MANIFEST, ensureAveHomePrivate, isAveHomeConfigurationRefused, requireAveHomeEffectSeal, setAveHomePrivacyAtBoot, setAveHomeConfigurationRefusedAtBoot, win32SystemBinary } from "../ave-home.js";
import { migrateAveHomeConfiguration, migrateAveHomeConfigurationAtBoot } from "../ave-home-configuration.js";
import { bindWindowsPermissionsWrite, setAveHomeConfigurationOwner, withAveHomeConfigurationWrite, writeOwnerConfigurationFile } from "../ave-home-configuration-access.js";
import { permissionsFilePath, readPermissionsFile, updatePermissionsFile } from "../../permissions/permissions-store.js";
import { _resetAveHomeTrustForTest, evaluateAveHomeTrustAtBoot } from "../ave-home-trust.js";
import * as atomic from "../../lib/atomic-file.js";
import * as service from "../../main/windows-paths/query-core.js";
import * as native from "../ave-home-configuration-rename.js";
import { commitConfigurationRename, type WindowsConfigurationRename } from "../ave-home-configuration-rename.js";
import * as transport from "../windows-boot-path-facts.js";
import * as facts from "../windows-path-facts.js";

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
  return { home, target, before, save, dispatch, privacy };
}

afterEach(async () => {
  await native.retireWindowsConfigurationPipe();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetAveHomeTrustForTest();
  _resetAveHomePrivacyForTest();
});

describe.runIf(process.platform === "win32")("sealed configuration commits", () => {
  it.each(["replace", "create", "committed", "committed-create"])("checks and commits %s in the native owner without a main-thread wait", async kind => {
    const { home, save, dispatch, target } = fixture();
    if (kind.endsWith("create")) renameSync(target, `${target}.preserved`);
    if (kind.startsWith("committed")) setAveHomeConfigurationRefusedAtBoot(home);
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
    const [request] = invoke.mock.calls[0] ?? [];
    expect(request?.targetIdentity === null).toBe(kind.endsWith("create"));
    expect(request?.committedMarkerIdentity !== undefined).toBe(kind.startsWith("committed"));
    expect(wait).not.toHaveBeenCalled();
    expect(readFileSync(target, "utf8")).toBe("changed");
  });

  describe.each(["create", "committed"])("%s", kind => {
    it("refuses a new owner while the inventory is in flight", async () => {
      const { target, save, home, before, dispatch } = fixture();
      if (kind === "create") renameSync(target, `${target}.preserved`);
      else setAveHomeConfigurationRefusedAtBoot(home);
      const read = facts.readWindowsBootDacls;
      const inspect = vi.spyOn(facts, "readWindowsBootDacls").mockImplementationOnce(async (...args) => {
        const rows = await read(...args);
        setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
        return rows;
      });
      await expect(save()).rejects.toThrow();
      expect(inspect).toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      if (kind === "create") expect(existsSync(target)).toBe(false);
      else expect(readFileSync(target, "utf8")).toBe(before);
    });

    it.each(["owner", "ACL"])("refuses a change in %s after staging", async change => {
      const { target, save, home, before, dispatch } = fixture();
      if (kind === "create") renameSync(target, `${target}.preserved`);
      else setAveHomeConfigurationRefusedAtBoot(home);
      let changed = false;
      dispatch.mockImplementation(async request => {
        if (change === "owner") setAveHomeConfigurationOwner(undefined);
        else execFileSync(win32SystemBinary("icacls"), [dirname(target), "/grant", "*S-1-1-0:R", "/q"], { windowsHide: true, stdio: "pipe" });
        changed = true;
        await commitConfigurationRename(request);
      });
      await expect(save()).rejects.toThrow();
      expect(changed).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
      if (kind === "create") expect(existsSync(target)).toBe(false);
      else expect(readFileSync(target, "utf8")).toBe(before);
    });
  });

  it("will not overwrite another writer's creation", async () => {
    const { target, save, dispatch } = fixture();
    renameSync(target, `${target}.preserved`);
    dispatch.mockImplementation(async input => {
      writeFileSync(target, "concurrent");
      await commitConfigurationRename(input);
    });
    await expect(save()).rejects.toThrow();
    expect(dispatch.mock.calls[0]?.[0].targetIdentity).toBeNull();
    expect(readFileSync(target, "utf8")).toBe("concurrent");
  });

  it("rechecks the marker on a committed-only home before consuming the stage", async () => {
    const { target, before, save, dispatch, home } = fixture();
    setAveHomeConfigurationRefusedAtBoot(home);
    dispatch.mockImplementation(async input => {
      writeFileSync(join(home, "config", AVE_HOME_CONFIGURATION_MARKER), "changed");
      await commitConfigurationRename(input);
    });
    await expect(save()).rejects.toThrow();
    expect(dispatch.mock.calls[0]?.[0].committedMarkerIdentity).toBeTruthy();
    expect(readFileSync(target, "utf8")).toBe(before);
  });

  it.each(["lost", "invalid receipt", "without grant", "lost owner", "private seal"])("does not replay a selected core replacement: %s", async outcome => {
    const { target, save, before, dispatch } = fixture();
    dispatch.mockRestore();
    const requests = vi.spyOn(transport, "renameWindowsConfiguration");
    const owner = new service.WindowsQueryCore("unused", "");
    let observed: { message: string; live: boolean } | undefined;
    const replaceConfiguration = vi.fn(async (message: string, grant: () => void, signal: AbortSignal, deadline: number) => {
      observed = { message, live: !signal.aborted && deadline > performance.now() };
      if (outcome === "without grant") return "C";
      if (outcome === "lost owner") setAveHomeConfigurationOwner(undefined);
      grant();
      if (outcome === "invalid receipt") return "CC";
      throw Object.assign(new Error("lost reply"), { code: "EBUSY" });
    });
    vi.spyOn(service, "windowsQueryCore").mockReturnValue(Object.assign(owner, { replaceConfiguration }));
    if (outcome === "private seal") vi.mocked(transport.getWindowsPathFactsWorkerEntry).mockReturnValue(undefined);
    const pending = save();
    if (outcome === "lost" || outcome === "invalid receipt") {
      await expect(pending).rejects.toMatchObject({ code: "AVE_RENAME_UNCONFIRMED" });
    } else await expect(pending).rejects.toThrow();
    expect(readFileSync(target, "utf8")).toBe(before);
    expect(replaceConfiguration).toHaveBeenCalledTimes(outcome === "private seal" ? 0 : 1);
    expect(requests).toHaveBeenCalledTimes(outcome === "private seal" ? 0 : 1);
    if (outcome !== "private seal") {
      expect(observed?.message.split("\n")).toHaveLength(11);
      expect(observed?.message.split("\n")[5]).toBe("settings.json");
      expect(observed?.live).toBe(true);
      expect(replaceConfiguration.mock.calls[0]?.[1]).toThrow();
    }
  });

  it.each(["queued", "prepared", "lost reply"])("guards the selected core permissions write when %s", async phase => {
    const { home, dispatch } = fixture();
    dispatch.mockRestore();
    evaluateAveHomeTrustAtBoot(home);
    const target = permissionsFilePath();
    const stage = vi.spyOn(atomic, "writeUtf8FileAtomicWithOwnedRename");
    const requests = vi.spyOn(transport, "renameWindowsConfiguration");
    let current = true;
    const owner = new service.WindowsQueryCore("unused", "");
    const replaceConfiguration = vi.fn(async (_message: string, grant: () => void, _signal: AbortSignal, _deadline: number,
      beforePrepare?: () => void) => {
      if (!beforePrepare) throw new Error("Missing admission");
      if (phase === "queued") current = false;
      beforePrepare();
      if (phase === "prepared") current = false;
      grant();
      throw Object.assign(new Error("lost reply"), { code: "EBUSY" });
    });
    vi.spyOn(service, "windowsQueryCore").mockReturnValue(Object.assign(owner, { replaceConfiguration }));
    const pending = updatePermissionsFile(target, file => { file.mode = "auto"; }, {
      refresh: async () => true, isCurrent: () => current,
    });
    if (phase === "lost reply") await expect(pending).rejects.toMatchObject({ code: "AVE_RENAME_UNCONFIRMED" });
    else await expect(pending).rejects.toThrow("Approval authority is unavailable");
    expect(stage).not.toHaveBeenCalled();
    expect(requests).toHaveBeenCalledOnce();
    expect(replaceConfiguration).toHaveBeenCalledOnce();
    const input = requests.mock.calls[0]?.[0];
    const exchange = replaceConfiguration.mock.calls[0];
    if (!input || !exchange) throw new Error("Missing permissions request");
    expect(input.stagePath).toBeUndefined();
    expect(input.expected).toBeUndefined();
    expect(input.targetIdentity).toBeNull();
    const digest = createHash("sha256").update(input.content).digest("base64");
    const expected = ["permissions-v1", input.sid, input.homeIdentity, "", String(Buffer.byteLength(input.content)), digest, input.content].join("\n");
    expect(exchange[0] === expected).toBe(true);
    expect(exchange[1]).toThrow();
    expect(exchange[4]).toThrow();
    expect(existsSync(target)).toBe(false);
  });

  it.each([0, 1_048_576, 1_048_577])("selects permissions staging by UTF-8 size (%i bytes)", async bytes => {
    const { home, dispatch } = fixture();
    dispatch.mockRestore();
    evaluateAveHomeTrustAtBoot(home);
    const target = permissionsFilePath();
    await updatePermissionsFile(target, file => { file.mode = "strict"; });
    const previous = readFileSync(target, "utf8");
    const stage = vi.spyOn(atomic, "writeUtf8FileAtomicWithOwnedRename");
    const requests = vi.spyOn(transport, "renameWindowsConfiguration");
    const owner = new service.WindowsQueryCore("unused", "");
    const replaceConfiguration = vi.fn(async (_message: string) => { throw new Error("prepare denied"); });
    vi.spyOn(service, "windowsQueryCore").mockReturnValue(Object.assign(owner, { replaceConfiguration }));
    expect(() => bindWindowsPermissionsWrite(join(home, "config", "permissions.json"))).toThrow();
    const write = bindWindowsPermissionsWrite(target);
    if (!write) throw new Error("Missing permissions binding");
    const json = '{\n  "label": "권한"\n}\n';
    const body = bytes === 0 ? "" : json + " ".repeat(bytes - Buffer.byteLength(json));
    await expect(write(body, () => {})).rejects.toThrow("prepare denied");
    expect(requests).toHaveBeenCalledOnce();
    expect(replaceConfiguration).toHaveBeenCalledOnce();
    const input = requests.mock.calls[0]?.[0];
    const message = replaceConfiguration.mock.calls[0]?.[0];
    if (!input || !message) throw new Error("Missing permissions request");
    expect(input.targetIdentity).toBeTruthy();
    if (bytes === 1_048_576) {
      expect(stage).not.toHaveBeenCalled();
      const digest = createHash("sha256").update(body).digest("base64");
      const expected = ["permissions-v1", input.sid, input.homeIdentity, input.targetIdentity, String(bytes), digest, body].join("\n");
      expect(message === expected).toBe(true);
    } else {
      expect(stage).toHaveBeenCalledOnce();
      expect(message.split("\n")[5]).toBe("permissions.json");
    }
    expect(readFileSync(target, "utf8") === previous).toBe(true);
  });

  it.each(["owner", "marker", "target", "grant"])("refuses a changed %s after native preparation", async change => {
    const { target, home, save, before, dispatch } = fixture();
    if (change === "marker") setAveHomeConfigurationRefusedAtBoot(home);
    let checks = 0;
    dispatch.mockImplementation(async input => commitConfigurationRename(input, () => {
      if (++checks !== 2) return;
      if (change === "owner") setAveHomeConfigurationOwner(undefined);
      if (change === "marker") writeFileSync(join(home, "config", AVE_HOME_CONFIGURATION_MARKER), "other");
      if (change === "target") writeFileSync(target, "concurrent");
      if (change === "grant") Atomics.store(input.claim, 0, 2);
    }));
    await expect(save()).rejects.toThrow();
    expect(checks).toBe(2);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(readFileSync(target, "utf8")).toBe(change === "target" ? "concurrent" : before);
  });

  it.each(["success", "revoked", "changed", "widened", "replaced-stage", "sibling", "retired"])("gates the native permissions commit after preparation: %s", async outcome => {
    const { home, dispatch } = fixture();
    dispatch.mockRestore();
    evaluateAveHomeTrustAtBoot(home);
    const target = permissionsFilePath();
    const wait = vi.spyOn(Atomics, "wait");
    const write = () => updatePermissionsFile(target, file => { file.mode = "strict"; });
    await write();
    const previous = readFileSync(target, "utf8");
    let current = true;
    let granted = false;
    const commit = native.commitConfigurationRename;
    const calls = vi.spyOn(native, "commitConfigurationRename").mockImplementation((input, assertCurrent, signal) => {
      let checks = 0;
      return commit(input, () => {
        if (++checks === 2) {
          granted = true;
          if (outcome === "revoked") current = false;
          if (outcome === "retired") void native.retireWindowsConfigurationPipe();
          if (outcome === "changed") writeFileSync(target, "other writer");
          if (outcome === "sibling") writeFileSync(join(home, "unrelated.log"), "entry");
          if (outcome === "widened") execFileSync(win32SystemBinary("icacls"), [home, "/grant", "*S-1-1-0:R", "/q"], { windowsHide: true, stdio: "pipe" });
          if (outcome === "replaced-stage") {
            if (!input.stagePath) throw new Error("Missing permissions stage");
            writeFileSync(input.stagePath, "replacement");
          }
        }
        assertCurrent?.();
      }, signal);
    });
    const result = updatePermissionsFile(target, file => { file.mode = "auto"; }, {
      refresh: async () => current, isCurrent: () => current,
    });
    if (outcome === "success" || outcome === "sibling" || outcome === "retired") {
      await result;
      expect((await readPermissionsFile(target))?.mode).toBe("auto");
      if (outcome === "retired") expect(native.retireWindowsConfigurationPipe()).toBeUndefined();
    } else {
      await expect(result).rejects.toThrow();
      expect(readFileSync(target, "utf8")).toBe(outcome === "changed" ? "other writer" : previous);
    }
    expect(granted).toBe(true);
    expect(calls).toHaveBeenCalledOnce();
    expect(wait).not.toHaveBeenCalled();
  });

  it("creates and recovers through the native migration owner without a synchronous wait", async () => {
    const home = homes();
    setFixtureOwner(dirname(home));
    vi.stubEnv("AVE_HOME", home);
    const privacy = ensureAveHomePrivate(home);
    const marker = join(home, "config", AVE_HOME_CONFIGURATION_MARKER);
    const wait = vi.spyOn(Atomics, "wait");
    await migrateAveHomeConfigurationAtBoot(privacy);
    expect(readFileSync(marker, "utf8")).toBe(AVE_HOME_CONFIGURATION_MARKER_CONTENT);
    writeFileSync(marker, "");
    await migrateAveHomeConfigurationAtBoot(privacy);
    expect(readFileSync(marker, "utf8")).toBe(AVE_HOME_CONFIGURATION_MARKER_CONTENT);
    expect(isAveHomeConfigurationRefused(home)).toBe(false);
    expect(wait).not.toHaveBeenCalled();
  });

  it("finds a moved owner-only configuration beyond the first batch without reading unrelated files", async () => {
    const { home } = fixture();
    for (let n = 0; n < 70; n++) mkdirSync(join(home, `folder-${n}`));
    renameSync(join(home, "config"), join(home, "z-moved"));
    // As on the next real boot, provision a fresh protected directory first.
    const privacy = ensureAveHomePrivate(home);
    expect(privacy.enforcement).toBe("win32-dacl");
    setAveHomePrivacyAtBoot(privacy);
    await migrateAveHomeConfigurationAtBoot(privacy);
    const manifest = JSON.parse(readFileSync(join(home, "config", AVE_HOME_TRUST_MANIFEST), "utf8"));
    expect(manifest.oneByOne).toBe(true);
  });

  it("preserves uncommitted user content and blocks writes after migration conflicts", async () => {
    const { target, save, dispatch, home, privacy } = fixture();
    writeFileSync(join(home, "config", AVE_HOME_CONFIGURATION_MARKER), "");
    writeFileSync(target, '{"user":true}');
    await migrateAveHomeConfigurationAtBoot(privacy);
    expect(isAveHomeConfigurationRefused(home)).toBe(true);
    await expect(save()).rejects.toThrow();
    expect(dispatch).not.toHaveBeenCalled();
    expect(readFileSync(target, "utf8")).toBe('{"user":true}');
  });

  it("commits the verified descriptor only once", async () => {
    const { target, save, dispatch } = fixture();
    await save();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(readFileSync(target, "utf8")).toBe("changed");
    const [request] = dispatch.mock.calls[0] ?? [];
    if (!request) throw new Error("No rename");
    expect(Atomics.load(request.claim, 0)).toBe(3);
    await expect(commitConfigurationRename(request)).rejects.toThrow();
  });

  it.each(["owner", "refused", "stage", "target", "directory", "timeout"])("denies a changed %s", async change => {
    const { target, before, save, dispatch, home } = fixture();
    let stateBeforeCommit: number | undefined;
    dispatch.mockImplementation(async input => {
      await Promise.resolve();
      if (change === "owner") setAveHomeConfigurationOwner(undefined);
      if (change === "refused") setAveHomeConfigurationRefusedAtBoot(home);
      if (change === "stage") {
        if (!input.stagePath) throw new Error("Missing configuration stage");
        writeFileSync(input.stagePath, "altered");
      }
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
      await commitConfigurationRename(change === "timeout" ? { ...input, deadline: 0 } : input);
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
      try { await commitConfigurationRename(input); }
      finally { close(held); }
    });
    await save();
    expect(dispatch.mock.calls.map(([request]) => Atomics.load(request.claim, 0))).toEqual([4, 3]);
    expect(readFileSync(target, "utf8")).toBe("changed");
  });

  it.each(["success", "claimed", "preflight"])("never replays after transport loss at %s", async phase => {
    const { target, before, save, dispatch } = fixture();
    dispatch.mockImplementation(async (input: WindowsConfigurationRename) => {
      if (phase === "success") await commitConfigurationRename(input);
      if (phase === "claimed") Atomics.store(input.claim, 0, 1);
      throw Object.assign(new Error("worker exited"), { code: "EBUSY" });
    });
    if (phase === "success") await save();
    else await expect(save()).rejects.toThrow();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(readFileSync(target, "utf8")).toBe(phase === "success" ? "changed" : before);
  });
});
