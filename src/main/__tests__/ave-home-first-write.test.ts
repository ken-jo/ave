// Native run 2 (Windows, fresh AVE_HOME): the home came out with only inherited ACEs and boot refused it as extra-principals.
// The entry point's first home write was a plain mkdir; the protection helper ran later, opened the existing directory and kept
// its inherited DACL. The fix has two phases: before the host-instance lock a start only creates a missing home through the
// helper; repair and sealing stay in bootstrap() under the lock. This models the helper's create-or-open on a real temp directory.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AveHomeCreateRuntime, AveHomePrivacyRuntime, WindowsDirectoryDacl } from "../../shared/ave-home.js";
import { windowsPathKindHelperUnavailable } from "../../shared/windows-paths/path-kind-errors.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";

const USER = "S-1-5-21-1004336348-11-77-1417";
const OWNER_ONLY = { sid: USER, accessControlType: 0, fileSystemRights: 2032127, inheritanceFlags: 3, propagationFlags: 0, isInherited: false };
const inherited = (sid: string) => ({ sid, accessControlType: 0, fileSystemRights: 2032127, inheritanceFlags: 3, propagationFlags: 0, isInherited: true });

let createdByHelper: Set<string>;
let createFails = false;
let transportFailure: Error | undefined;
/** The temp directory grants other accounts access, so mkdtemp inherits it (POSIX stand-in for an inherited %TEMP% DACL). */
let looseTemp = false;
const madeTemp: string[] = [];
const order: string[] = [];
const fullProtection = vi.hoisted(() => vi.fn());

/** OpenHome with the create disposition: a directory it creates carries the owner-only descriptor. */
const createRuntime = (): AveHomeCreateRuntime => ({
  platform: "win32",
  exists: (path) => existsSync(path),
  create: (home) => {
    order.push("create");
    if (transportFailure) throw transportFailure;
    if (createFails) throw new Error("helper failed");
    mkdirSync(home, { recursive: true });
    createdByHelper.add(home);
  },
});

/** The full protect path's view: a helper-created directory is protected; an existing one keeps the DACL it already had. */
function protectRuntime(): AveHomePrivacyRuntime {
  return { platform: "win32", readDacls: (paths: readonly string[]): WindowsDirectoryDacl[] => paths.map((path) => {
    if (!existsSync(path)) { mkdirSync(path); createdByHelper.add(path); }
    return createdByHelper.has(path)
      ? { path, currentUserSid: USER, ownerSid: USER, elevated: false, protected: true, rules: [{ ...OWNER_ONLY }] }
      : { path, currentUserSid: USER, ownerSid: USER, elevated: false, protected: false,
        rules: [{ ...OWNER_ONLY, isInherited: true }, inherited("S-1-5-18"), inherited("S-1-5-32-544")] };
  }) };
}

vi.mock("../../shared/ave-home.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/ave-home.js")>();
  return {
    ...actual,
    createAveHomeIfAbsent: (home?: string) => actual.createAveHomeIfAbsent(home, createRuntime()),
    // The full protection (repair, runtime-root claim, root repair) belongs to the lock holder only.
    ensureAveHomePrivate: (...args: Parameters<typeof actual.ensureAveHomePrivate>) => { fullProtection(...args); return actual.ensureAveHomePrivate(...args); },
  };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    mkdirSync: vi.fn((...args: Parameters<typeof actual.mkdirSync>) => { order.push(`mkdir ${String(args[0])}`); return actual.mkdirSync(...args); }),
    mkdtempSync: vi.fn((prefix: string) => {
      const made = actual.mkdtempSync(prefix);
      madeTemp.push(made);
      if (looseTemp) actual.chmodSync(made, 0o755);
      return made;
    }),
  };
});

vi.mock("electron", () => ({ app: {}, protocol: {}, shell: {} }));
vi.mock("../e2e-window-policy.js", () => ({ configureE2eWindowPolicy: vi.fn() }));

describe("the pre-lock AVE_HOME write of a process start", () => {
  let parent: string;
  let home: string;
  let prevCwd: string;

  beforeEach(() => {
    prevCwd = process.cwd();
    parent = realpathSync(mkdtempSync(join(tmpdir(), "ave-first-write-")));
    home = join(parent, "ave-379-run2");
    vi.stubEnv("AVE_HOME", home);
    vi.stubEnv("SystemRoot", "C:\\Windows");
    createdByHelper = new Set();
    createFails = false;
    transportFailure = undefined;
    looseTemp = false;
    order.length = 0;
    fullProtection.mockClear();
  });

  afterEach(async () => {
    const leftCwd = process.cwd();
    process.chdir(prevCwd);
    if (basename(leftCwd).startsWith("ave-workspace-")) await cleanupTmpDir(leftCwd);
    for (const made of madeTemp.splice(0)) if (basename(made).startsWith("ave-workspace-")) await cleanupTmpDir(made);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    const { _resetAveHomePrivacyForTest } = await import("../../shared/ave-home.js");
    _resetAveHomePrivacyForTest();
    await cleanupTmpDir(parent);
  });

  it("creates a fresh home through the helper before any other write, so the lock holder finds it protected", async () => {
    const { ensureWorkspaceCwd } = await import("../ensure-workspace-cwd.js");
    const actual = await vi.importActual<typeof import("../../shared/ave-home.js")>("../../shared/ave-home.js");
    expect(existsSync(home)).toBe(false);

    ensureWorkspaceCwd(); // desktop module load and the headless host, before the host-instance lock
    expect(order[0]).toBe("create");
    expect(order.indexOf(`mkdir ${join(home, "workspace")}`)).toBeGreaterThan(0);
    expect(createdByHelper.has(home)).toBe(true);

    // bootstrap(), under the lock
    expect(actual.ensureAveHomePrivate(home, protectRuntime()).enforcement).toBe("win32-dacl");
  });

  it("never runs the full protection (repair and claim) before the lock", async () => {
    const { ensureWorkspaceCwd } = await import("../ensure-workspace-cwd.js");
    ensureWorkspaceCwd();
    mkdirSync(join(home, "secrets")); // a second start on a home that now needs subdirectory work
    ensureWorkspaceCwd();
    expect(fullProtection).not.toHaveBeenCalled();

  });

  it("seals the unavailable home for desktop startup before opening a workspace", async () => {
    const { ensureWorkspaceCwd } = await import("../ensure-workspace-cwd.js");
    const { getAveHomePrivacyFailure, isAveHomeConfigurationRefused } = await import("../../shared/ave-home.js");
    transportFailure = windowsPathKindHelperUnavailable("No reply");
    const tempCount = madeTemp.length;
    expect(ensureWorkspaceCwd(true)).toBeUndefined();
    expect(getAveHomePrivacyFailure()).toMatchObject({ home, category: "helper-unavailable", reason: "Restart Ave; if it persists, reinstall Ave." });
    expect(isAveHomeConfigurationRefused(home)).toBe(true);
    expect(madeTemp).toHaveLength(tempCount);
    expect(process.cwd()).toBe(prevCwd);
    expect(existsSync(home)).toBe(false);
  });

  it.each(["--exec", "--set-secret=test-key"])("refuses %s before dispatch when the home helper is unavailable", async flag => {
    const { runEarlyBootEnv } = await import("../early-boot-env.js");
    const { execModeRequested } = await import("../exec-mode-request.js");
    const { parseExecFlags } = await import("../exec-mode.js");
    const { getAveHomePrivacyFailure, isAveHomeConfigurationRefused } = await import("../../shared/ave-home.js");
    const { translate } = await import("../../i18n/index.js");
    const fs = await import("node:fs");
    const stderr = vi.spyOn(fs, "writeSync").mockReturnValue(0);
    const stopped = new Error("Process exited");
    const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw stopped; });
    const dispatch = vi.fn();
    const argv = ["ave", flag];
    expect(parseExecFlags(argv, prevCwd)).toHaveProperty("secret");
    transportFailure = windowsPathKindHelperUnavailable("No reply");
    const tempCount = madeTemp.length;

    expect(() => {
      runEarlyBootEnv(!execModeRequested(argv));
      dispatch();
    }).toThrow(stopped);
    expect(stderr).toHaveBeenCalledWith(2, `${translate("en", "shellExecution.homePrivacyHelperUnavailable")}\n`);
    expect(exit).toHaveBeenCalledWith(1);
    expect(getAveHomePrivacyFailure()).toMatchObject({ home, category: "helper-unavailable" });
    expect(isAveHomeConfigurationRefused(home)).toBe(true);
    expect(madeTemp).toHaveLength(tempCount);
    expect(process.cwd()).toBe(prevCwd);
    expect(existsSync(home)).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("spawns nothing once the home exists", async () => {
    mkdirSync(home, { recursive: true });
    order.length = 0;
    const { ensureWorkspaceCwd } = await import("../ensure-workspace-cwd.js");
    ensureWorkspaceCwd();
    expect(order).not.toContain("create");
  });

  it("never plain-creates the home when the helper fails; the start anchors outside AVE_HOME", async () => {
    createFails = true;
    const { ensureWorkspaceCwd } = await import("../ensure-workspace-cwd.js");
    const cwd = ensureWorkspaceCwd();
    expect(existsSync(home)).toBe(false);
    expect(order.filter((entry) => entry.startsWith(`mkdir ${home}`))).toEqual([]);
    // A fresh, empty directory of its own: the cwd is the default workspace root, so the shared temp root must never be it.
    expect(cwd).not.toBe(tmpdir());
    expect(dirname(cwd)).toBe(tmpdir());
    expect(basename(cwd)).toMatch(/^ave-workspace-/);
    expect(readdirSync(cwd)).toEqual([]);
    expect(realpathSync(process.cwd())).toBe(realpathSync(cwd));
    const { buildAllowedScope } = await import("../../permissions/allowed-directories.js");
    const { directories } = buildAllowedScope([]);
    const fold = (path: string) => realpathSync(path).toLowerCase().replaceAll("\\", "/");
    expect(directories.map((dir) => dir.toLowerCase())).toContain(fold(cwd));
    expect(directories.map((dir) => dir.toLowerCase())).not.toContain(fold(tmpdir()));
  });

  // The mode bits are the POSIX half of the shared private-temp check; on Windows the same check relies on the per-user temp DACL.
  it.runIf(process.platform !== "win32")("refuses to start in a fallback other accounts can open, and names no profile path", async () => {
    createFails = true;
    looseTemp = true;
    const { ensureWorkspaceCwd, WorkspaceFallbackUnsafeError } = await import("../ensure-workspace-cwd.js");
    let refused: unknown;
    try { ensureWorkspaceCwd(); } catch (error) { refused = error; }
    expect(refused).toBeInstanceOf(WorkspaceFallbackUnsafeError);
    expect((refused as Error).message).toMatch(/ave-workspace-\S+ is not private to this account \(mode 755/);
    expect((refused as Error).message).not.toContain(tmpdir());
    expect(realpathSync(process.cwd())).toBe(realpathSync(prevCwd));
  });

  it("refuses the fallback whenever the shared private-temp check fails", async () => {
    createFails = true;
    const scratch = await import("../../shared/ave-scratch.js");
    vi.spyOn(scratch, "verifyPrivateTempDir").mockImplementation((path) => ({ ok: false, path, reason: "is a symbolic link" }));
    const { ensureWorkspaceCwd, WorkspaceFallbackUnsafeError } = await import("../ensure-workspace-cwd.js");
    expect(() => ensureWorkspaceCwd()).toThrow(WorkspaceFallbackUnsafeError);
    expect(scratch.verifyPrivateTempDir).toHaveBeenCalledWith(madeTemp.at(-1));
    expect(basename(madeTemp.at(-1)!)).toMatch(/^ave-workspace-/);
    expect(realpathSync(process.cwd())).toBe(realpathSync(prevCwd));
  });

  it("removes the fallback on exit only while it is still empty", async () => {
    createFails = true;
    const exits: Array<() => void> = [];
    vi.spyOn(process, "once").mockImplementation(((event: string, listener: () => void) => {
      if (event === "exit") exits.push(listener);
      return process;
    }) as typeof process.once);
    const { ensureWorkspaceCwd } = await import("../ensure-workspace-cwd.js");

    const empty = ensureWorkspaceCwd();
    expect(exits).toHaveLength(1);
    exits[0]!();
    expect(existsSync(empty)).toBe(false);
    expect(realpathSync(process.cwd())).toBe(realpathSync(tmpdir()));

    const used = ensureWorkspaceCwd();
    writeFileSync(join(used, "notes.txt"), "keep");
    mkdirSync(join(used, "project"));
    exits[1]!();
    expect(readdirSync(used).sort()).toEqual(["notes.txt", "project"]);
  });

  it("is the defect it fixes: a plain mkdir before the helper leaves a home the lock holder refuses", async () => {
    const actual = await vi.importActual<typeof import("../../shared/ave-home.js")>("../../shared/ave-home.js");
    mkdirSync(join(home, "workspace"), { recursive: true }); // the old ensureWorkspaceCwd
    expect(actual.ensureAveHomePrivate(home, protectRuntime())).toMatchObject({ enforcement: "none", category: "extra-principals" });
  });
});
