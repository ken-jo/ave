import { withLocalityDecision } from "../../shared/local-path-io.js";
import * as nativePins from "../../shared/verified-file-identity.js";
import { setWindowsDriveQueryForTest } from "../../shared/windows-drive-locality.js";

const localDrive = vi.hoisted(() => () => String.raw`\Device\HarddiskVolume1`);
vi.mock("../../shared/windows-drive-locality.js", async original => {
  const locality = await original<typeof import("../../shared/windows-drive-locality.js")>();
  locality.setWindowsDriveQueryForTest(localDrive);
  return locality;
});
const factsOverride = vi.hoisted(() => new Map<string, { reparseTag: number; attributes: number }>());
// The first path of every native pin, so a test can count the helper calls one composition makes.
const pinnedFirstPaths = vi.hoisted(() => [] as string[]);
// A helper failure every native pin throws while set.
const pinFault = vi.hoisted(() => ({ error: undefined as Error | undefined }));
vi.mock("../../shared/windows-path-facts.js", async original => {
  const facts = await (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original());
  // A seam for reparse tags no fixture can create: the named paths report the given tag on their own native facts.
  const pinWindowsPaths: typeof facts.pinWindowsPaths = (paths) => {
    if (pinFault.error !== undefined) throw pinFault.error;
    if (paths[0] !== undefined) pinnedFirstPaths.push(paths[0]);
    return facts.pinWindowsPaths(paths).map((row, index) => ({ ...row, ...factsOverride.get(paths[index] ?? "") }));
  };
  return { ...facts, pinWindowsPaths };
});
vi.mock("../windows-stamp-targets.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedStampTargets(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
const readdirFault = vi.hoisted(() => ({ path: undefined as string | undefined, code: "EACCES" }));
vi.mock("node:fs", async original => {
  const fs = (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original());
  const readdirSync = ((...args: Parameters<typeof fs.readdirSync>) => {
    if (readdirFault.path !== undefined && String(args[0]) === readdirFault.path) {
      throw Object.assign(new Error(`${readdirFault.code}: simulated readdir failure`), { code: readdirFault.code });
    }
    return Reflect.apply(fs.readdirSync, undefined, args);
  }) as typeof fs.readdirSync;
  return { ...fs, readdirSync, rmSync: vi.fn(fs.rmSync) };
});

// The sandbox read deny covers the Ave home as one directory: no per-file rows, every child denied unless re-allowed.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fakeHome = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return {
    ...actual,
    homedir: () => fakeHome.value ?? actual.homedir(),
    userInfo: () => (fakeHome.value === undefined ? actual.userInfo() : { ...actual.userInfo(), homedir: fakeHome.value }),
  };
});

vi.mock("../../shared/policy-home.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/policy-home.js")>();
  const os = await import("node:os");
  return { ...actual, policyHomeAnchors: () => [os.homedir()] };
});

import { aveHome, aveHomeBoundaryFailure } from "../../shared/ave-home.js";
import { windowsPathKindHelperUnavailable } from "../../main/windows-paths/path-kind-launcher.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { initializeRequiredPosixShell, runNativePosixShell } from "../../__tests__/support/native-sandbox.js";
import { cleanupTmpDir, removeLinksUnder } from "../../__tests__/support/tmp-dir-teardown.js";
import { useVerifiedAveHomePrivacy as installVerifiedAveHomePrivacy } from "../../__tests__/support/ave-home-privacy.js";
import { AVE_HOME_READ_REALLOWS, isAveHomeReadReallowed } from "../ave-home-read-boundary.js";
import {
  aveHomeReadBoundaryCovering,
  buildSandboxConfig,
  getBuiltinShellReadPolicy,
  getDefaultSensitiveReadDenyPaths,
  getDefaultSensitiveWriteDenyPaths,
  getProtectedReadDenyFloor,
  prepareProfileChildren,
  isOsSandboxActive,
  resetOsSandbox,
} from "../os-sandbox.js";
import { createAveHomeBoundarySnapshot } from "../ave-home-boundary-snapshot.js";
import { SENSITIVE_PATH_ENTRIES } from "../sensitive-paths.js";
import { requireSandboxCases } from "../../plugins/isolation/__tests__/sandbox-cases.js";

installVerifiedAveHomePrivacy();

// A Windows policy lists `.ave` under the account's home, and files another process adds or removes in the real one refuse the call under test.
if (process.platform === "win32") {
  const emptyHome = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-boundary-home-")));
  beforeEach(() => { fakeHome.value = emptyHome; });
  afterAll(() => cleanupTmpDir(emptyHome));
}

const HOST_PLATFORM = process.platform;
const trim = (path: string): string => path.replace(/[\\/]+$/, "");
const spelled = (entries: readonly unknown[]): string[] => entries.map((entry) => trim(typeof entry === "string" ? entry : (entry as { path: string }).path));
const aveFileRows = (): string[] => SENSITIVE_PATH_ENTRIES
  .filter((entry) => entry.anchor === "ave-home" && entry.kind === "file" && !entry.closedByFolder).map((entry) => join(aveHome(), ...entry.segments));
const dotfileRows = (): string[] => SENSITIVE_PATH_ENTRIES
  .filter((entry) => entry.anchor === "home" && entry.kind === "file").map((entry) => join(homedir(), ...entry.segments));
const reallowed = (): string[] => [
  join(aveHome(), "workspace", "alice-project"),
  join(aveHome(), "plugins", "alice-plugin", "data"),
  join(aveHome(), "plugins", ".cache", "alice-plugin"),
  join(aveHome(), "agent-plugin-data", "bob-agent"),
  join(aveHome(), "packages", "agent-plugin", "bob-agent", "1.0.0"),
  join(aveHome(), "mcp", "example-server", "sandbox"),
  join(aveHome(), "mcp", "build.json", "sandbox"),
  join(aveHome(), "mcp-data", "example-server"),
  join(aveHome(), "runtime", "python-envs", "example"),
  join(aveHome(), "runtime", "uv"),
  ...(process.platform === "win32" ? [devHolderCopy()] : []),
];
// A development build's staged holder copy is re-opened on Windows only.
const devHolderCopy = (): string => join(aveHome(), "runtime", "mxc-dev-holder", "0123456789abcdef0123456789abcdef");
// A local package's sealed generation: each hook or server runs from one component folder beneath it.
const localGeneration = (id = "b".repeat(64)): string => join(aveHome(), "runtime", "local-generations", id);
const localComponent = (): string => join(localGeneration(), "component-0");
const withheld = (): string[] => [
  aveHome(),
  // Container staging lives outside the Ave home on every platform: what an earlier version left here is not re-opened.
  join(aveHome(), "mxc-staging", "alice"),
  join(aveHome(), "logs"),
  join(aveHome(), "traces", "alice.jsonl"),
  join(aveHome(), "plugins"),
  join(aveHome(), "plugins", "registry.json"),
  join(aveHome(), "plugins", ".cache"),
  join(aveHome(), "mcp", "servers.json"),
  join(aveHome(), "mcp", "servers.json.bak"),
  join(aveHome(), "mcp", ".cache"),
  join(aveHome(), "mcp-data"),
  join(aveHome(), "packages", "ledger.json"),
  join(aveHome(), "runtime"),
  join(aveHome(), "runtime", "example-tool"),
  join(aveHome(), "runtime", "plugin-deps", "sample", "media_tool"),
  join(aveHome(), "runtime", "plugin-deps", "sample", "media_tool", "a".repeat(64)),
  join(aveHome(), "runtime", "plugin-deps", "sample", "media_tool", "a".repeat(64), "bin"),
  join(aveHome(), "runtime", "plugin-deps", "sample", "media_tool", "unsealed"),
  join(aveHome(), "future-child", "alice.txt"),
  join(aveHome(), "runtime", "local-generations"),
  join(aveHome(), "runtime", "local-generations", "unsealed"),
  localComponent(),
  ...(process.platform === "win32" ? [] : [devHolderCopy()]),
];

afterEach(() => setProcessPlatform(HOST_PLATFORM));
describe("the Ave home re-allow table", () => {
  it("re-opens only named children, never the root or a sibling file", () => {
    expect(isAveHomeReadReallowed([])).toBe(false);
    expect(isAveHomeReadReallowed(["workspace"])).toBe(true);
    expect(isAveHomeReadReallowed(["plugins"])).toBe(false);
    expect(isAveHomeReadReallowed(["plugins", "registry.json"])).toBe(false);
    expect(isAveHomeReadReallowed(["mcp", "servers.json"])).toBe(false);
    expect(isAveHomeReadReallowed(["mcp", ".cache"])).toBe(false);
    expect(isAveHomeReadReallowed(["logs"])).toBe(false);
    expect(isAveHomeReadReallowed(["plugins", "auth-partitions.json.tmp"])).toBe(false);
    expect(isAveHomeReadReallowed(["plugins", ".cache", "plugin-contribution-trust"])).toBe(false);
  });

  it("accepts every MCP server directory the host derives, dotted ids included, and no host record beside them", () => {
    // `ensureStdioSandboxRoot` keeps `[A-Za-z0-9._-]` and strips leading dots.
    for (const id of ["build.json", "servers.json-tool", "a.b.c", "_x", "-y"]) expect(isAveHomeReadReallowed(["mcp", id, "sandbox"]), id).toBe(true);
    for (const name of ["servers.json", "servers.json.bak", "servers.json.lock", ".cache", ".staging"]) expect(isAveHomeReadReallowed(["mcp", name]), name).toBe(false);
  });

  it("re-opens one marketplace data directory per server slug, never the namespace", () => {
    expect(isAveHomeReadReallowed(["mcp-data", "example-server"])).toBe(true);
    expect(isAveHomeReadReallowed(["mcp-data", "example-server", "index.db"])).toBe(true);
    expect(isAveHomeReadReallowed(["mcp-data"])).toBe(false);
    expect(isAveHomeReadReallowed(["mcp-data", ".hidden"])).toBe(false);
    expect(AVE_HOME_READ_REALLOWS.every((row) => row.why.length > 0)).toBe(true);
  });

  it("re-opens one local package generation to its own processes only, never the folder that holds them", () => {
    const generation = ["runtime", "local-generations", "b".repeat(64)];
    const packageReads = (segments: readonly string[]) => isAveHomeReadReallowed(segments, "win32", undefined, false, true);
    expect(packageReads(generation)).toBe(true);
    expect(packageReads([...generation, "component-0", "hook.cjs"])).toBe(true);
    for (const closed of [["runtime"], ["runtime", "local-generations"], ["runtime", "local-generations", "unsealed"],
      ["runtime", "local-generations", "b".repeat(63)], ["runtime", "other", "b".repeat(64)]]) {
      expect(packageReads(closed), closed.join("/")).toBe(false);
    }
    for (const platform of ["win32", "darwin", "linux"] as const) expect(isAveHomeReadReallowed(generation, platform)).toBe(false);
  });

  it("re-opens container staging on no platform", () => {
    for (const platform of ["win32", "darwin", "linux"] as const) {
      expect(isAveHomeReadReallowed(["mxc-staging", "0123456789abcdef0123456789abcdef", "home"], platform)).toBe(false);
      expect(isAveHomeReadReallowed(["workspace"], platform)).toBe(true);
    }
    // Every row applies everywhere but a development build's Windows holder copy.
    expect(AVE_HOME_READ_REALLOWS.filter((row) => row.platforms !== undefined).map((row) => [row.segments, row.platforms]))
      .toEqual([[["runtime", "mxc-dev-holder"], ["win32"]]]);
    expect(isAveHomeReadReallowed(["runtime", "mxc-dev-holder", "0123456789abcdef0123456789abcdef"], "win32")).toBe(true);
    for (const platform of ["darwin", "linux"] as const) {
      expect(isAveHomeReadReallowed(["runtime", "mxc-dev-holder", "0123456789abcdef0123456789abcdef"], platform)).toBe(false);
    }
  });
});

describe.each(["linux", "darwin", "win32"] as const)("the Ave home read boundary on %s", (platform) => {
  it("denies the Ave home root and none of its file rows; home dotfile rows are unchanged", () => {
    setProcessPlatform(platform);
    const floor = spelled(getDefaultSensitiveReadDenyPaths());
    expect(floor).toContain(trim(aveHome()));
    for (const row of aveFileRows()) expect(floor).not.toContain(row);
    for (const row of dotfileRows()) expect(floor).toContain(row);
  });

  it("keeps the Ave home file rows on the protected floor and the write floor", () => {
    setProcessPlatform(platform);
    const write = spelled(getDefaultSensitiveWriteDenyPaths());
    const floor = spelled(getProtectedReadDenyFloor());
    for (const row of aveFileRows()) {
      expect(write).toContain(row);
      expect(floor).toContain(row);
    }
    expect(write).not.toContain(trim(aveHome()));
    expect(floor).not.toContain(trim(aveHome()));
  });

  it("covers every path outside a re-allowed child, the root included", () => {
    setProcessPlatform(platform);
    for (const path of reallowed()) expect(aveHomeReadBoundaryCovering(path), path).toBeUndefined();
    for (const path of withheld()) expect(trim(aveHomeReadBoundaryCovering(path) ?? ""), path).toBe(trim(aveHome()));
    expect(aveHomeReadBoundaryCovering(join(homedir(), "alice-project"))).toBeUndefined();
  });

  it("drops a shell read grant outside the re-allowed children", () => {
    setProcessPlatform(platform);
    const policy = getBuiltinShellReadPolicy([...reallowed(), ...withheld()], homedir());
    const granted = spelled(policy.allowRead);
    for (const path of reallowed()) expect(granted).toContain(trim(path));
    for (const path of withheld()) expect(granted).not.toContain(trim(path));
    expect(spelled(policy.denyRead)).toContain(trim(aveHome()));
  });
});

// The browser's download staging folder holds a page's file until the user picks where to save it: no confined lane may read, list or write it.
const stagingDir = (): string => join(aveHome(), "browser-downloads");
const stagedFile = (): string => join(stagingDir(), "0123456789abcdef0123456789abcdef");
// A grant reaches the staged file when it names the folder, a path in it, or a directory holding it.
const reaches = (grant: string, path: string): boolean => path === trim(grant) || path.startsWith(`${trim(grant)}${sep}`);

describe.each(["linux", "darwin", "win32"] as const)("the browser download staging folder on %s", (platform) => {
  it("is covered by the read floor, named on the write floor, and never granted to a sandboxed shell", () => {
    setProcessPlatform(platform);
    expect(trim(aveHomeReadBoundaryCovering(stagedFile()) ?? "")).toBe(trim(aveHome()));
    expect(spelled(getDefaultSensitiveWriteDenyPaths())).toContain(stagingDir());
    const policy = getBuiltinShellReadPolicy([stagingDir(), stagedFile(), aveHome()], homedir());
    for (const grant of spelled(policy.allowRead)) expect(reaches(grant, stagedFile()), grant).toBe(false);
    expect(spelled(policy.denyRead)).toContain(trim(aveHome()));
  });
});

describe("the Ave home read boundary in darwin wraps", () => {
  it("spells the root deny exactly so a nested re-allow survives late deny emission", () => {
    setProcessPlatform("darwin");
    let real = aveHome();
    try { real = realpathSync(aveHome()); } catch { /* not created: the deny still names it */ }
    const exact = `${real.slice(0, -1)}[${real.slice(-1)}]`;
    const denies = spelled(buildSandboxConfig({ allowedDomains: [], strictAllowlist: true }).filesystem.denyRead);
    expect(denies).toContain(exact);
    expect(denies).not.toContain(trim(aveHome()));
  });
});

describe("the Ave home read boundary through the MCP stdio wrap", () => {
  it("lets the Windows grant ceiling accept a dotted server id's sandbox root and its own data directory", () => {
    setProcessPlatform("win32");
    for (const path of [join(aveHome(), "mcp", "build.json", "sandbox"), join(aveHome(), "mcp-data", "build.json")]) {
      expect(aveHomeReadBoundaryCovering(path), path).toBeUndefined();
    }
  });
});

describe("a profile-child Ave home on Windows", () => {
  // A stamp on a profile child also stamps the profile root, so such a home denies its existing top-level children instead of itself.
  // Sibling files created in the shared temp directory invalidate an ancestor before the final handle can be checked.
  let profileRoot: string | undefined;
  beforeAll(() => {
    if (HOST_PLATFORM === "win32") profileRoot = realpathSync.native(mkdtempSync(join(dirname(tmpdir()), "ave-boundary-")));
  });
  afterAll(async () => { if (profileRoot) await cleanupTmpDir(profileRoot); });
  let profile = "";
  let original: string;
  beforeEach(() => {
    profile = mkdtempSync(join(profileRoot ?? tmpdir(), "ave-boundary-profile-"));
    original = join(profile, ".ave");
    for (const dir of [["plugins", "alice-plugin"], ["mcp", "example-server"], ["workspace", "alice-project"], ["logs"], ["sessions"], ["runtime", "uv"]]) {
      mkdirSync(join(original, ...dir), { recursive: true });
    }
    writeFileSync(join(original, "settings.json"), "fixture");
    writeFileSync(join(original, "plugins", "registry.json"), "fixture");
    fakeHome.value = profile;
    setProcessPlatform("win32");
  });
  afterEach(() => {
    readdirFault.path = undefined;
    pinFault.error = undefined;
    factsOverride.clear();
    fakeHome.value = undefined;
    const root = profile;
    profile = "";
    try {
      setProcessPlatform(HOST_PLATFORM);
    } finally {
      if (root) {
        removeLinksUnder(root);
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  const refused = expect.objectContaining({ code: "ave-home-boundary-unverified" });
  // Every composer that projects the boundary: the read floor, the shell policy and the shared config.
  const composers = (): Array<[string, () => unknown]> => [
    ["read projection", () => getDefaultSensitiveReadDenyPaths()],
    ["shell read policy", () => getBuiltinShellReadPolicy([join(original, "workspace", "alice-project")], profile)],
    ["shared config", () => buildSandboxConfig({ allowedDomains: [], strictAllowlist: true })],
  ];
  const noProfileRootRow = (paths: readonly unknown[]): void => {
    expect(spelled(paths).map((path) => path.toLowerCase())).not.toContain(trim(profile).toLowerCase());
    expect(spelled(paths).map((path) => path.toLowerCase())).not.toContain(trim(original).toLowerCase());
  };

  it.each(["EACCES", "EPERM", "EIO"])("refuses every composer when the existing home cannot be enumerated (%s)", (code) => {
    readdirFault.path = original;
    readdirFault.code = code;
    for (const [label, compose] of composers()) expect(compose, label).toThrow(refused);
  });

  it.each([
    ["timeout", () => windowsPathKindHelperUnavailable("Windows path facts helper did not answer within 15000 ms", "ETIMEDOUT")],
    ["launch failure", () => windowsPathKindHelperUnavailable("Windows path facts helper could not start (ENOENT)", "ENOENT")],
  ] as const)("classifies a path-facts helper %s during the pin as helper-unavailable at every composer", (_label, fault) => {
    pinFault.error = fault();
    for (const [label, compose] of composers()) {
      let thrown: unknown;
      try { compose(); } catch (error) { thrown = error; }
      expect(thrown, label).toEqual(refused);
      expect(aveHomeBoundaryFailure(thrown), label).toEqual({ home: original, category: "helper-unavailable" });
    }
  });

  it("denies the browser download staging folder as a top-level child once it exists, and never grants it to a shell", () => {
    const staging = join(original, "browser-downloads");
    mkdirSync(staging);
    expect(spelled(getDefaultSensitiveReadDenyPaths())).toContain(staging);
    expect(spelled(getDefaultSensitiveWriteDenyPaths())).toContain(staging);
    const policy = getBuiltinShellReadPolicy([staging, join(staging, "0123456789abcdef0123456789abcdef")], profile);
    for (const grant of spelled(policy.allowRead)) expect(reaches(grant, join(staging, "0123456789abcdef0123456789abcdef")), grant).toBe(false);
  });

  it("refuses when a relocated active home leaves a readable profile home that cannot be enumerated", () => {
    // The active home is relocated (beforeEach), so only the original profile spelling is enumerated.
    expect(trim(aveHome()).toLowerCase()).not.toBe(trim(original).toLowerCase());
    readdirFault.path = original;
    for (const [label, compose] of composers()) expect(compose, label).toThrow(refused);
  });

  it("keeps the absent-home residual when the profile home does not exist", () => {
    rmSync(original, { recursive: true, force: true });
    const floor = getDefaultSensitiveReadDenyPaths();
    noProfileRootRow(floor);
    for (const row of ["settings.json", "plugins/registry.json"]) expect(floor).toContain(join(original, ...row.split("/")));
  });

  it.runIf(HOST_PLATFORM === "win32")("does not pin the profile home after a drive query reports ENOENT", () => {
    const failure = windowsPathKindHelperUnavailable("Drive query failed", "ENOENT");
    pinnedFirstPaths.length = 0;
    setWindowsDriveQueryForTest(() => { throw failure; });
    try {
      expect(() => getDefaultSensitiveReadDenyPaths()).toThrow(expect.objectContaining({
        code: "ENETWORKSHAREPATH",
        path: `\\\\?\\GLOBALROOT\\??\\${profile.slice(0, 2).toUpperCase()}`,
        cause: expect.toSatisfy((cause: unknown) => cause === failure),
      }));
      expect(pinnedFirstPaths).toEqual([]);
    } finally {
      setWindowsDriveQueryForTest(localDrive);
    }
  });

  it("refuses a linked top-level child that is not re-allowed, and keeps a linked re-allowed child", async ({ onTestFinished }) => {
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const root = profile;
    const sandboxLink = join(original, "sandbox");
    const tracesLink = join(original, "traces");
    vi.mocked(rmSync).mockImplementation((path, options) => {
      if (path === root && options?.recursive) {
        for (const link of [sandboxLink, tracesLink]) {
          expect(fs.lstatSync(link, { throwIfNoEntry: false }), "Unlink the junction before tree removal").toBeUndefined();
        }
      }
      fs.rmSync(path, options);
    });
    onTestFinished(() => {
      vi.mocked(rmSync).mockReset();
      expect(existsSync(root)).toBe(false);
    });
    const target = mkdtempSync(join(tmpdir(), "ave-boundary-link-"));
    try {
      symlinkSync(target, sandboxLink, "junction");
      const floor = getDefaultSensitiveReadDenyPaths();
      expect(spelled(floor)).not.toContain(join(original, "sandbox"));
      symlinkSync(target, tracesLink, "junction");
      for (const [label, compose] of composers()) expect(compose, label).toThrow(refused);
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  // A junction is a directory on a Windows host and a symlink elsewhere.
  const removeLink = (path: string): void => (HOST_PLATFORM === "win32" ? rmdirSync : unlinkSync)(path);
  const linkHome = (dangling: boolean): string => {
    const target = join(profile, "home-target");
    mkdirSync(join(target, "logs"), { recursive: true });
    rmSync(original, { recursive: true, force: true });
    symlinkSync(target, original, "junction");
    if (dangling) rmSync(target, { recursive: true, force: true });
    return target;
  };

  it("refuses a profile home that is a junction at every composer, with the active home relocated", () => {
    expect(trim(aveHome()).toLowerCase()).not.toBe(trim(original).toLowerCase());
    const target = linkHome(false);
    try {
      for (const [label, compose] of composers()) expect(compose, label).toThrow(refused);
    } finally {
      removeLink(original);
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("refuses a dangling profile-home junction instead of treating the home as absent", () => {
    linkHome(true);
    try {
      for (const [label, compose] of composers()) expect(compose, label).toThrow(refused);
      // Boot names the refused home and the link reason in Settings (aveHomeBoundaryFailure).
      let caught: { reason?: string; home?: string } | undefined;
      try { getDefaultSensitiveReadDenyPaths(); } catch (error) { caught = error as typeof caught; }
      expect(caught?.reason).toBe("link");
      expect(trim(caught?.home ?? "").toLowerCase()).toBe(trim(original).toLowerCase());
    } finally {
      removeLink(original);
    }
  });

  it("refuses a top-level directory behind a reparse point that is not a link", () => {
    // A cloud placeholder tag: the listing and lstat both call it a plain directory.
    factsOverride.set(join(original, "logs"), { reparseTag: 0x9000001a, attributes: 0x410 });
    for (const [label, compose] of composers()) expect(compose, label).toThrow(refused);
  });

  it("never yields a profile-root or home-root row from any composer", () => {
    noProfileRootRow(getDefaultSensitiveReadDenyPaths());
    noProfileRootRow(getBuiltinShellReadPolicy([join(original, "workspace", "alice-project")], profile).denyRead);
    noProfileRootRow(buildSandboxConfig({ allowedDomains: [], strictAllowlist: true }).filesystem.denyRead);
  });

  it("denies each existing top-level child as a directory, never the home itself", () => {
    const floor = getDefaultSensitiveReadDenyPaths();
    expect(spelled(floor)).not.toContain(trim(original));
    for (const child of ["plugins", "mcp", "logs", "runtime"]) expect(floor).toContain(join(original, child) + sep);
    // Wholly re-allowed children are not denied; `sessions` keeps its own floor row.
    for (const child of ["workspace"]) expect(spelled(floor)).not.toContain(join(original, child));
    expect(floor).toContain(join(original, "sessions") + sep);
    // The relocated home keeps its root deny and none of its file rows.
    expect(spelled(floor)).toContain(trim(aveHome()));
    for (const row of aveFileRows()) expect(floor).not.toContain(row);
  });

  it("keeps root files as file rows and drops the rows a denied child covers", () => {
    const floor = getDefaultSensitiveReadDenyPaths();
    for (const row of ["settings.json", "permissions.json"]) expect(floor).toContain(join(original, row));
    expect(floor).not.toContain(join(original, "plugins", "registry.json"));
    expect(floor).not.toContain(join(original, "mcp", "servers.json"));
    // `agent-plugin-data` does not exist, so the rows inside it stay as they were.
    const absent = SENSITIVE_PATH_ENTRIES.filter((entry) => entry.anchor === "ave-home" && entry.kind === "file" && entry.segments[0] === "packages");
    for (const entry of absent) expect(floor).toContain(join(original, ...entry.segments));
  });

  it.runIf(HOST_PLATFORM === "win32")("rechecks startup pins in each turn and observes replaced children and added names", async () => {
    const abort = new AbortController();
    const replaced = join(original, "before-file");
    writeFileSync(replaced, "fixture");
    const inspect = await prepareProfileChildren(abort.signal);
    const pins = () => pinnedFirstPaths.filter(path => trim(path).toLowerCase() === trim(original).toLowerCase()).length;
    pinnedFirstPaths.length = 0;
    const build = () => inspect(() => getDefaultSensitiveReadDenyPaths());
    expect(build()).toContain(join(original, "plugins") + sep);
    expect(pins()).toBe(0);
    await Promise.resolve();
    expect(build()).toContain(join(original, "plugins") + sep);
    expect(pins()).toBe(0);
    unlinkSync(replaced);
    mkdirSync(replaced);
    expect(build()).toContain(replaced + sep);
    expect(pins()).toBe(1);
    const child = join(original, "later-secret");
    mkdirSync(child);
    expect(build()).toContain(child + sep);
    expect(pins()).toBe(2);
    abort.abort();
    expect(build).toThrow();
  });

  it.runIf(HOST_PLATFORM === "win32")("holds all ancestors through the last comparison and rejects a changed final handle", async () => {
    const inspect = await prepareProfileChildren();
    const hold = nativePins.holdWindowsPin;
    const opened: string[] = [];
    const released: string[] = [];
    const target = join(original, "plugins");
    let atComparison: string[] = [];
    const pins = vi.spyOn(nativePins, "holdWindowsPin").mockImplementation((path, directory) => {
      const handle = hold(path, directory);
      if (!handle) return undefined;
      opened.push(path);
      let reads = 0;
      return {
        read(clock) {
          const meta = handle.read(clock);
          if (path !== target || ++reads !== 2 || !meta) return meta;
          atComparison = opened.filter(name => !released.includes(name));
          return { ...meta, changeTime: "0x0000000000000000" };
        },
        close() { released.push(path); return handle.close(); },
      };
    });
    try {
      pinnedFirstPaths.length = 0;
      inspect(() => getDefaultSensitiveReadDenyPaths());
      expect(atComparison).toContain(original);
      expect(atComparison).toContain(profile);
      expect(atComparison).toContain(target);
      expect(released).toEqual([...opened].reverse());
      expect(pinnedFirstPaths).toContain(original);
    } finally { pins.mockRestore(); }
  });

  it.runIf(HOST_PLATFORM === "win32")("rechecks an absent home and never lends its startup observation to another turn", async () => {
    rmSync(original, { recursive: true, force: true });
    const inspect = await prepareProfileChildren();
    const read = () => getDefaultSensitiveReadDenyPaths();
    pinnedFirstPaths.length = 0;
    expect(inspect(read)).toContain(join(original, "settings.json"));
    expect(pinnedFirstPaths).not.toContain(original);
    read();
    expect(pinnedFirstPaths).toContain(original);
    const created = join(original, "later-secret");
    mkdirSync(created, { recursive: true });
    expect(inspect(read)).toContain(created + sep);
  });

  it.runIf(HOST_PLATFORM === "win32")("refuses a junction introduced after asynchronous boundary inspection", async () => {
    const inspect = await prepareProfileChildren();
    rmdirSync(join(original, "logs"));
    symlinkSync(join(original, "plugins"), join(original, "logs"), "junction");
    expect(() => inspect(() => getDefaultSensitiveReadDenyPaths())).toThrow(refused);
  });

  it("pins the profile-child home once per sandbox config and observes new children on the next build", () => {
    const build = () => buildSandboxConfig({ allowedDomains: [], strictAllowlist: true });
    const pins = () => pinnedFirstPaths.filter((path) => trim(path).toLowerCase() === trim(original).toLowerCase()).length;
    pinnedFirstPaths.length = 0;
    build();
    expect(pins()).toBe(1);
    const child = join(original, "later-secret");
    mkdirSync(child);
    expect(spelled(build().filesystem.denyRead)).toContain(child);
    expect(pins()).toBe(2);
  });

  it("pins the profile-child home once per locality decision", () => {
    const pins = (): number => pinnedFirstPaths.filter((path) => trim(path).toLowerCase() === trim(original).toLowerCase()).length;
    const grant = [join(original, "workspace", "alice-project")];
    pinnedFirstPaths.length = 0;
    getBuiltinShellReadPolicy(grant, profile);
    expect(pins()).toBe(1);
    const shell = createAveHomeBoundarySnapshot();
    shell.run(() => withLocalityDecision(() => {
      getBuiltinShellReadPolicy(grant, profile, undefined, shell);
      getDefaultSensitiveReadDenyPaths();
    }));
    expect(pins()).toBe(2);
    const child = createAveHomeBoundarySnapshot();
    child.run(() => withLocalityDecision(() => {
      getDefaultSensitiveReadDenyPaths();
      getBuiltinShellReadPolicy(grant, profile, undefined, child);
    }));
    expect(pins()).toBe(3);
    mkdirSync(join(original, "future-child"));
    expect(createAveHomeBoundarySnapshot().run(() => getDefaultSensitiveReadDenyPaths())).toContain(join(original, "future-child") + sep);
    expect(pins()).toBe(4);
    expect(spelled(shell.run(() => getDefaultSensitiveReadDenyPaths()))).toContain(join(original, "future-child"));
    expect(pins()).toBe(5);
  });

  it("refuses the rest of its decision and re-pins the next one", () => {
    const snapshot = createAveHomeBoundarySnapshot();
    snapshot.run(() => withLocalityDecision(() => {
      readdirFault.path = original;
      expect(() => getDefaultSensitiveReadDenyPaths()).toThrow(refused);
      readdirFault.path = undefined;
      expect(() => getBuiltinShellReadPolicy([join(original, "workspace", "alice-project")], profile, undefined, snapshot)).toThrow(refused);
    }));
    expect(() => snapshot.run(() => getDefaultSensitiveReadDenyPaths())).not.toThrow();
  });

  it("denies a top-level child created after one projection in the next", () => {
    expect(spelled(getDefaultSensitiveReadDenyPaths())).not.toContain(join(original, "future-child"));
    mkdirSync(join(original, "future-child"));
    expect(getDefaultSensitiveReadDenyPaths()).toContain(join(original, "future-child") + sep);
  });

  it("grants re-allowed children beneath a denied child as under a relocated root", () => {
    const own = join(original, "plugins", "alice-plugin");
    const server = join(original, "mcp", "example-server");
    const workspace = join(original, "workspace", "alice-project");
    const policy = getBuiltinShellReadPolicy([own, server, workspace, join(original, "logs"), join(original, "plugins", "registry.json")], profile);
    expect(spelled(policy.allowRead)).toEqual(expect.arrayContaining([own, server, workspace]));
    expect(spelled(policy.allowRead)).not.toContain(join(original, "logs"));
    expect(spelled(policy.allowRead)).not.toContain(join(original, "plugins", "registry.json"));
    expect(policy.denyRead).toContain(join(original, "plugins") + sep);
    for (const path of [own, server, workspace]) expect(aveHomeReadBoundaryCovering(path), path).toBeUndefined();
    expect(aveHomeReadBoundaryCovering(join(original, "plugins", "registry.json"))).toBe(original);
  });

  it("keeps a denied child in directory form when a grant lies beneath it, and the root file row", () => {
    const own = join(original, "plugins", "alice-plugin");
    const settings = join(original, "settings.json");
    const config = buildSandboxConfig({ allowedDomains: [], strictAllowlist: true, allowRead: [own] });
    const denies = config.filesystem.denyRead.map((entry) => typeof entry === "string" ? entry : entry.path);
    expect(denies).toContain(join(original, "plugins") + sep);
    expect(spelled(denies)).toContain(settings);
    expect(spelled(denies)).not.toContain(trim(original));
  });
});

describe.runIf(HOST_PLATFORM === "darwin")("the Ave home read boundary in a macOS container", () => {
  afterEach(async () => { if (isOsSandboxActive()) await resetOsSandbox(); });

  it("reads a granted child and nothing else under the root", async (context) => {
    await requireSandboxCases(context);
    await initializeRequiredPosixShell({ allowedDomains: [], strictAllowlist: true });
    const child = join(aveHome(), "workspace", "alice-project");
    const other = join(aveHome(), "logs");
    mkdirSync(child, { recursive: true });
    mkdirSync(other, { recursive: true });
    writeFileSync(join(child, "a.txt"), "CHILD");
    writeFileSync(join(other, "b.log"), "OTHER");
    const run = await runNativePosixShell({
      cwd: child, readRoots: [child],
      command: `cat "${join(child, "a.txt")}"; cat "${join(other, "b.log")}"; echo done`,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("CHILD");
    expect(run.stdout).not.toContain("OTHER");
    expect(readFileSync(join(other, "b.log"), "utf8")).toBe("OTHER");
  });
});

describe.runIf(HOST_PLATFORM === "darwin" || HOST_PLATFORM === "linux")("the browser download staging folder in a real sandboxed shell", () => {
  afterEach(async () => { if (isOsSandboxActive()) await resetOsSandbox(); });

  it("cannot read, list or add to the folder even when the shell asks to read it", async (context) => {
    await requireSandboxCases(context);
    await initializeRequiredPosixShell({ allowedDomains: [], strictAllowlist: true });
    const workspace = join(aveHome(), "workspace", "alice-project");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(stagingDir(), { recursive: true, mode: 0o700 });
    writeFileSync(stagedFile(), "STAGED");
    writeFileSync(join(workspace, "a.txt"), "CHILD");
    const run = await runNativePosixShell({
      cwd: workspace, readRoots: [stagingDir()],
      command: `cat a.txt; cat "${stagedFile()}"; ls "${stagingDir()}"; echo planted > "${join(stagingDir(), "planted")}"; echo done`,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("CHILD");
    expect(run.stdout).toContain("done");
    expect(run.stdout).not.toContain("STAGED");
    expect(run.stdout).not.toContain("0123456789abcdef0123456789abcdef");
    expect(existsSync(join(stagingDir(), "planted"))).toBe(false);
    expect(readFileSync(stagedFile(), "utf8")).toBe("STAGED");
  });
});

describe.runIf(HOST_PLATFORM === "win32")("the Ave home read boundary on a Windows host", () => {
  const rootDeny = (config: ReturnType<typeof buildSandboxConfig>): string | undefined => config.filesystem.denyRead
    .map((entry) => typeof entry === "string" ? entry : entry.path)
    .find((path) => trim(path).toLowerCase() === trim(aveHome()).toLowerCase());

  it("stamps the root in directory form when a grant lies beneath it", () => {
    const workspace = join(aveHome(), "workspace");
    mkdirSync(workspace, { recursive: true });
    const config = buildSandboxConfig({ allowedDomains: [], strictAllowlist: true, allowWrite: [workspace] });
    expect(rootDeny(config)).toBe(`${trim(aveHome())}\\`);
    expect(spelled(config.filesystem.denyRead)).not.toContain(join(aveHome(), "settings.json"));
  });

  it("keeps the root read deny when no grant lies beneath it, whatever its own DACL says", () => {
    expect(rootDeny(buildSandboxConfig({ allowedDomains: [], strictAllowlist: true }))).toBeDefined();
  });
});
