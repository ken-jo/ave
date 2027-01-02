import childProcess from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, win32 as winPath } from "node:path";
import * as localFacts from "../../shared/windows-paths/local-facts.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerMxcShellLaunchAdmissionFixture } from "../../__tests__/support/mxc-shell-launch-admission.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { configureHostResources } from "../../main/host-resources.js";
import * as osSandbox from "../../permissions/os-sandbox.js";
import { windowsPathKindHelperUnavailable } from "../../main/windows-paths/path-kind-launcher.js";
import * as helperPath from "../../main/windows-paths/path-kind-launcher.js";
import { getLocale, setLocale, t } from "../../i18n/index.js";
import { closed, echoParentProxy, openTunnel, probePort, within } from "../../__tests__/support/proxy-tunnel-probe.js";
import { deferWatchedReceipt, isWatchedWorkspaceConsumable, listWatchedQuarantine, pruneWatchedRows, WATCHED_ROW_VIOLATION, watchedProtectedRows } from "../../permissions/windows-watched-rows.js";

const h = vi.hoisted(() => ({
  openRelay: vi.fn(),
  floor: vi.fn(() => [] as string[]),
  userDenies: vi.fn(() => [] as string[]),
  boundary: vi.fn((_path: string): string | undefined => undefined),
  privateRoots: vi.fn(() => [] as string[]),
  liveHomes: new Set<string>(),
  wxcExec: vi.fn(async () => String.raw`C:\Ave\resources\mxc\x64\wxc-exec.exe`),
  registerPort: vi.fn(),
  recordRefusal: vi.fn(),
  closeRelay: vi.fn(async () => {}),
  // The synthetic C: drive the fixture paths live on. A placeholder is a non-link reparse directory (a cloud file), and a
  // vanished entry is still listed but gone when looked up; a listing reports both, and every link, as a link.
  drive: new Map<string, { path: string; kind: DriveKind; target?: string }>(),
  listed: [] as string[],
  replaced: new Set<string>(),
  // The volume's file system, and the change time of each entry that is not the settled one. A volume without a name keeps no times.
  fileSystem: null as string | null,
  changed: new Map<string, bigint>(),
  settled: 1_000_000_000_000_000n,
  afterRanking: vi.fn(),
  gitServicingSupported: vi.fn(() => true),
  gitProbe: vi.fn(),
  profileRoots: undefined as string[] | undefined,
  readGitServicingValue: undefined as undefined | ((name: string) => string),
  pathHelperRuns: 0,
  // Keep native scratch paths on the same volume outside the synthetic fixture tree.
  synthetic: /^(?:\\\\\?\\)?c:\\(?:(?:work|users\\(?:alice|bob))(?:\\|$)|users\\?$|$)/iu,
  // The runtime root start-up proved, or the refusal of one that was not.
  startRoot: vi.fn((): string => "C:\\Users\\alice\\AppData\\Local\\ai.agent-connector.ave\\mxc-runtime"),
  // Stands for the issued-HOME identity check (its own suite runs it on real directories): the invocation's HOME itself.
  issuedHome: vi.fn((cwd: string, home: string | undefined): boolean => cwd === home),
  assertHome: vi.fn(),
  // Notified as each launch pass checks the HOME and the declared state; the test reads which decision each ran in.
  observe: undefined as undefined | ((check: string) => void),
  afterTransport: undefined as undefined | (() => void),
}));

vi.mock("../../shared/sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: ((file: string, args?: readonly string[], options?: unknown) => {
    if (h.readGitServicingValue !== undefined && /\\reg\.exe$/iu.test(file)) {
      return h.readGitServicingValue(args?.[3] ?? "");
    }
    if (/\\ave-path-kind\.exe$/iu.test(file)) h.pathHelperRuns += 1;
    return Reflect.apply(actual.execFileSync, actual, [file, args, options]);
  }) as typeof actual.execFileSync };
});
vi.mock("../../permissions/mxc-runtime-root.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../permissions/mxc-runtime-root.js")>(),
  requireMxcContainerStartRoot: () => h.startRoot(),
}));
vi.mock("../../permissions/sandbox-home-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../permissions/sandbox-home-registry.js")>();
  return {
    ...actual,
    isIssuedContainerHome: (cwd: string, home: string | undefined) => h.issuedHome(cwd, home),
    assertIssuedContainerHomeInPlace: (home: string | undefined) => { h.observe?.("home"); h.assertHome(home); actual.assertIssuedContainerHomeInPlace(home); },
  };
});
vi.mock("../../permissions/confinement-state-paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../permissions/confinement-state-paths.js")>();
  return {
    ...actual,
    declaredConfinementStatePaths: (...args: Parameters<typeof actual.declaredConfinementStatePaths>) => {
      h.observe?.("declared");
      return actual.declaredConfinementStatePaths(...args);
    },
  };
});
type DriveKind = "dir" | "file" | "link" | "placeholder" | "vanished";
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { win32 } = await import("node:path");
  const synthetic = (path: unknown): path is string => typeof path === "string" && h.synthetic.test(path);
  const spell = (path: string) => win32.normalize(path.replace(/^\\\\\?\\/u, ""));
  const key = (path: string) => spell(path).toLowerCase().replace(/\\$/u, "");
  const resolve = (path: string, hops = 0): string | undefined => {
    let current: string | undefined = spell(path).slice(0, 3).toUpperCase();
    for (const part of spell(path).slice(3).split("\\").filter(Boolean)) {
      const next = h.drive.get(key(win32.join(current, part)));
      if (next === undefined || next.kind === "vanished") return undefined;
      current = next.kind !== "link" ? next.path : hops > 8 || next.target === undefined ? undefined : resolve(next.target, hops + 1);
      if (current === undefined) return undefined;
    }
    return current;
  };
  const lookup = (path: string) => {
    if (spell(path).length === 3) return { path: spell(path).toUpperCase(), kind: "dir" as const, target: undefined };
    const parent = resolve(win32.dirname(spell(path)));
    const found = parent === undefined ? undefined : h.drive.get(key(win32.join(parent, win32.basename(spell(path)))));
    return found?.kind === "vanished" ? undefined : found;
  };
  const missing = (path: string) => Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  const stats = (kind: DriveKind) => ({ nlink: 1, isSymbolicLink: () => kind === "link",
    isDirectory: () => kind === "dir" || kind === "placeholder", isFile: () => kind === "file" });
  const real = (path: string) => {
    const resolved = resolve(path);
    if (resolved === undefined) throw missing(path);
    return resolved;
  };
  return { ...actual,
    existsSync: (path: unknown) => synthetic(path) ? resolve(path) !== undefined : actual.existsSync(path as string),
    accessSync: ((path: unknown, mode?: number) => synthetic(path) ? void real(path) : actual.accessSync(path as string, mode)) as typeof actual.accessSync,
    lstatSync: ((path: unknown, options?: { throwIfNoEntry?: boolean; bigint?: boolean }) => {
      if (!synthetic(path)) return actual.lstatSync(path as string, options as never);
      const found = lookup(path);
      if (found !== undefined) return options?.bigint
        ? { ...stats(found.kind), nlink: 1n, dev: h.fileSystem === null ? 1n : 7n, ino: BigInt(found.path.length), size: 1n,
          ctimeNs: h.fileSystem === null ? 1n : h.changed.get(key(found.path)) ?? h.settled }
        : stats(found.kind);
      if (options?.throwIfNoEntry === false) return undefined;
      throw missing(path);
    }) as typeof actual.lstatSync,
    statSync: ((path: unknown, options?: unknown) => synthetic(path) ? stats(lookup(real(path))?.kind ?? "dir")
      : actual.statSync(path as string, options as never)) as typeof actual.statSync,
    readlinkSync: ((path: unknown, options?: unknown) => {
      if (!synthetic(path)) return actual.readlinkSync(path as string, options as never);
      const found = lookup(path);
      if (found?.kind !== "link" || found.target === undefined) throw Object.assign(new Error(`EINVAL: ${path}`), { code: "EINVAL" });
      return found.target;
    }) as typeof actual.readlinkSync,
    realpathSync: Object.assign((path: unknown, options?: unknown) => synthetic(path) ? real(path) : actual.realpathSync(path as string, options as never),
      { native: (path: unknown, options?: unknown) => synthetic(path) ? real(path) : actual.realpathSync.native(path as string, options as never) }),
    opendirSync: ((path: unknown, options?: unknown) => {
      if (!synthetic(path)) return actual.opendirSync(path as string, options as never);
      const directory = real(path);
      h.listed.push(spell(path));
      const entries = [...h.drive.values()].filter(entry => win32.dirname(entry.path).toLowerCase() === directory.toLowerCase())
        .map(entry => ({ name: win32.basename(entry.path), isSymbolicLink: () => entry.kind !== "dir" && entry.kind !== "file",
          isDirectory: () => entry.kind === "dir", isFile: () => entry.kind === "file" }));
      return { readSync: () => entries.shift() ?? null, closeSync: () => {} };
    }) as typeof actual.opendirSync,
  };
});
// Admission pins the synthetic drive by the same entries; other drives keep the native facts.
vi.mock("../../shared/windows-path-facts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/windows-path-facts.js")>();
  const { win32 } = await import("node:path");
  const { createHash } = await import("node:crypto");
  const fs = await import("node:fs");
  type Facts = ReturnType<typeof actual.pinWindowsPaths>[number];
  const facts = (path: string): Facts => {
    const entry = fs.lstatSync(path, { throwIfNoEntry: false });
    const canonical = entry === undefined ? null : fs.realpathSync.native(path);
    const listed = h.drive.get(win32.normalize(path).toLowerCase().replace(/\\$/u, ""));
    const link = entry?.isSymbolicLink() === true;
    const reparseTag = link ? 0xa0000003 : listed?.kind === "placeholder" ? 0x9000001a : 0;
    const directory = entry?.isDirectory() === true || link;
    const id = canonical === null ? null
      : `0x${createHash("md5").update(canonical.toLowerCase()).update(h.replaced.has(canonical.toLowerCase()) ? ":replacement" : "").digest("hex")}`;
    const volume = id === null ? null : "0x0000000000000007";
    return { exists: canonical !== null, canonical, directory, attributes: (directory ? 0x10 : 0) | (reparseTag === 0 ? 0 : 0x400),
      volumeSerial: volume, volumeSerialNumber: volume, fileId: id, fileIndex: id, changeTime: id === null ? null : "0x0000000000000001",
      fileSystemName: id === null ? null : h.fileSystem, reparseTag, reparseTarget: link ? listed?.target ?? null : null, ancestors: [] };
  };
  const pin = (path: string): Facts => {
    const ancestors: Facts[] = [];
    for (let parent = win32.dirname(path); ; parent = win32.dirname(parent)) {
      ancestors.unshift(facts(parent));
      if (parent === win32.dirname(parent)) break;
    }
    return { ...facts(path), ancestors };
  };
  const owned = (paths: readonly string[]) => paths.map(path => ({
    ...pin(path), canonical: win32.toNamespacedPath(path),
    currentUserSid: "S-1-5-21-1000", dacl: { owner: "S-1-5-21-1000" },
  }));
  return { ...actual,
    readWindowsDacls: (paths: readonly string[], options?: Parameters<typeof actual.readWindowsDacls>[1]) =>
      paths.every(path => h.synthetic.test(path)) ? owned(paths) : actual.readWindowsDacls(paths, options),
    readWindowsBootDacls: async (paths: readonly string[], options?: Parameters<typeof actual.readWindowsBootDacls>[1]) =>
      paths.every(path => h.synthetic.test(path)) ? owned(paths) : actual.readWindowsBootDacls(paths, options),
    holdWindowsDirectory: async (path: string) => h.synthetic.test(path)
      ? { isHeld: () => true, onLoss: () => () => {}, release: async () => {} } : actual.holdWindowsDirectory(path),
    pinWindowsPaths: (paths: readonly string[], options?: { batch?: boolean }) => paths.every(path => !h.synthetic.test(path))
    ? actual.pinWindowsPaths(paths, options)
    : paths.flatMap(path => h.synthetic.test(path) ? [pin(path)] : actual.pinWindowsPaths([path])) };
});
vi.mock("../../shared/policy-home.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../shared/policy-home.js")>();
  return { ...actual, policyHomeAnchors: () => h.profileRoots ?? actual.policyHomeAnchors() };
});
vi.mock("../../shared/verified-executable.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../shared/verified-executable.js")>(),
  resolveVerifiedExecutable: () => ({ executable: String.raw`C:\Program Files\Git\ucrt64\bin\git.exe` }),
}));
vi.mock("../../shared/host-git-probe.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../shared/host-git-probe.js")>(),
  runGitProbeAsync: h.gitProbe,
}));
function onDrive(path: string, kind: DriveKind = "dir", target?: string): void {
  for (let parent = winPath.dirname(path); parent !== winPath.dirname(parent); parent = winPath.dirname(parent)) {
    if (!h.drive.has(parent.toLowerCase())) h.drive.set(parent.toLowerCase(), { path: parent, kind: "dir" });
  }
  h.drive.set(path.toLowerCase(), { path, kind, ...(target === undefined ? {} : { target }) });
}
/** A change of a folder's entries moves the folder's time, as NTFS does. */
function later(folder: string): void {
  h.changed.set(folder.toLowerCase(), BigInt(Date.now()) * 1_000_000n);
}
vi.mock("../../permissions/egress-host-listener.js", () => ({
  openHostEgressListener: h.openRelay,
}));

vi.mock("../../permissions/os-sandbox.js", () => ({
  aveHomeReadBoundaryCovering: h.boundary,
  aveHomeReadBoundaryRoots: () => [],
  appOwnedSandboxPrivateRoots: h.privateRoots,
  // Stand-ins with the real functions' meaning: a path at or under a root, and a path at or inside a HOME the host still holds.
  protectedReadDenyMatcher: (roots: readonly string[]) => (path: string) =>
    roots.find((root) => `${path.toLowerCase()}\\`.startsWith(root.toLowerCase())),
  insideOwnWindowsSandboxHome: (path: string, home: string | undefined) =>
    home !== undefined && h.liveHomes.has(home) && (path === home || path.startsWith(`${home}\\`)),
  getProtectedReadDenyFloor: h.floor,
  getUserReadDenies: h.userDenies,
  getUserWriteDenies: () => [],
  getWindowsProxyPortRange: () => [60080, 60089],
}));
vi.mock("../../permissions/mxc-git-discovery.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../permissions/mxc-git-discovery.js")>(),
  hostSupportsVacantGitRows: h.gitServicingSupported,
}));
vi.mock("../../permissions/mxc-windows.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../permissions/mxc-windows.js")>();
  return { ...actual,
    rankMxcFilesystem: (...args: Parameters<typeof actual.rankMxcFilesystem>) => {
      const ranked = actual.rankMxcFilesystem(...args);
      h.afterRanking();
      return ranked;
    },
    getHostWxcExecIdentity: () => "verified-launcher",
    resolveHostWxcExecPath: h.wxcExec,
    openMxcRequestTransport: vi.fn(async (...args: Parameters<typeof actual.openMxcRequestTransport>) => {
      const transport = await actual.openMxcRequestTransport(...args);
      h.afterTransport?.();
      return transport;
    }),
  };
});
// Stands for the warm path-facts session: notes which pins run inside it, and can leave it out or end it as a closed one would.
// With a worker file as its entry, the real session answers.
const warm = vi.hoisted(() => ({ depth: 0, absent: false, dead: false, entry: undefined as string | undefined }));
vi.mock("../../shared/windows-boot-path-facts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/windows-boot-path-facts.js")>();
  return { ...actual,
    withWindowsRuntimePathFacts: <T>(check: () => T): T => {
      if (warm.absent) return check();
      if (warm.entry !== undefined) return actual.withWindowsRuntimePathFacts(check, warm.entry);
      warm.depth += 1;
      try { return check(); } finally { warm.depth -= 1; }
    },
  };
});
vi.mock("../../permissions/windows-directory-hold.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../permissions/windows-directory-hold.js")>();
  // The native open does not see the synthetic drive.
  return { ...actual, holdGitFolders: vi.fn((roots: readonly string[], open?: Parameters<typeof actual.holdGitFolders>[1]) =>
    actual.holdGitFolders(roots, roots.some(root => h.synthetic.test(root)) ? () => () => {} : open)) };
});
vi.mock("../../permissions/windows-confinement-evidence.js", () => {
  const observation = { backend: "container" };
  return { observeWindowsBackend: vi.fn(() => observation), reportWindowsBackendLoss: vi.fn(), parserStartsWithoutProxy: vi.fn(() => false) };
});

import { savedFileDenies } from "../../permissions/rules/scoped-rule-matcher.js";
import { prepareMxcShellLaunch, rowsWithinLaunchScope, type PrepareMxcShellLaunchInput } from "../mxc-shell-launch.js";
import { observeWindowsBackend, parserStartsWithoutProxy, reportWindowsBackendLoss } from "../../permissions/windows-confinement-evidence.js";
import { createContainedShellLifecycle } from "../contained-shell-lifecycle.js";
import { buildMxcShellRequest, MXC_REQUEST_CHARACTER_LIMIT, openMxcRequestTransport, probeMxcPowerShellStart } from "../../permissions/mxc-windows.js";
import { admitMxcGitDiscoveryProject, measureMxcGitMarkers } from "../../permissions/mxc-git-discovery.js";
import { configureEnclosingRepository, discoverEnclosingRepository } from "../../permissions/enclosing-repository-discovery.js";
import { ObligationRefusedError } from "../../permissions/admitted-obligation.js";
import { mxcConfinementStatePaths } from "../../permissions/mxc-runtime-root.js";
import { egressInvocationOwner, onEgressInvocationReleased, openEgressInvocation } from "../../permissions/egress-invocations.js";
import * as invocationProxy from "../../permissions/egress-invocation-listener.js";
import * as policyPipe from "../../permissions/mxc-policy-pipe.js";
import * as releaseGate from "../../permissions/mxc-start-authorization.js";
import * as sandboxCapability from "../../permissions/sandbox-capability.js";
import { forgetIssuedContainerHome, issuePrivateRead, liveSandboxProcessHomes, recordIssuedContainerHome } from "../../permissions/sandbox-home-registry.js";
import { decisionMemo } from "../../shared/local-path-io.js";
import * as windowsDriveLocality from "../../shared/windows-drive-locality.js";
import * as gitDiscovery from "../../permissions/mxc-git-discovery.js";
import * as windowsPathFacts from "../../shared/windows-path-facts.js";
import { _retireWindowsRuntimePathFactsForTest } from "../../shared/windows-boot-path-facts.js";
import { holdGitFolders } from "../../permissions/windows-directory-hold.js";
import { captureShellWorkingDirectoryIdentity, matchesShellWorkingDirectoryIdentity } from "../../permissions/shell-working-directory-identity.js";

// The container route goes away: no capability, announced as a status change.
function endRoute(): () => void {
  const requested = sandboxCapability.isShellSandboxRequestedAtBoot();
  vi.mocked(sandboxCapability.detectMxcShellCapability).mockReturnValue(undefined);
  sandboxCapability.setShellSandboxRequestedAtBoot(!requested);
  return () => sandboxCapability.setShellSandboxRequestedAtBoot(requested);
}

const WS = String.raw`C:\work\repo`;
beforeEach(() => {
  const locale = getLocale();
  setLocale("en");
  vi.stubEnv("SystemRoot", "C:\\Windows");
  h.drive.clear();
  h.replaced.clear();
  h.afterRanking.mockReset();
  h.fileSystem = null;
  h.changed.clear();
  h.listed.length = 0;
  onDrive(WS);
  return () => { setLocale(locale); };
});
registerMxcShellLaunchAdmissionFixture("tok");
const INPUT = {
  savedFileDenies: undefined,
  secretsClosedIn: undefined,
  egressToken: "tok",
  commandLine: "cmd.exe /d /c echo hi",
  cwd: WS,
  filesystem: { allowWrite: [WS], allowRead: [], denyRead: [], denyWrite: [] },
  env: { SYSTEMROOT: String.raw`C:\Windows`, LOCALAPPDATA: String.raw`C:\Users\u\AppData\Local` },
  timeoutMs: 5_000,
  exists: () => true,
};

// The relay stand-in hands its close to the lifecycle at allocation, as the runtime relay does.
function relay(port = 9): void {
  h.openRelay.mockImplementation(async (_token: string, admission?: { adopt(close: () => Promise<void>): void }) => {
    admission?.adopt(h.closeRelay);
    return { port, proxyAuthorization: "Basic eA==", registerPort: h.registerPort, recordRefusal: h.recordRefusal, close: h.closeRelay };
  });
}

function thrownBy(effect: () => unknown): unknown {
  try { effect(); } catch (error) { return error; }
  throw new Error("expected a refusal");
}

function decodeRequest(argv: readonly string[]): Record<string, any> {
  expect(argv[1]).toBe("--config-base64");
  return JSON.parse(Buffer.from(argv[2] ?? "", "base64").toString("utf8"));
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("prepareMxcShellLaunch", () => {
  it.runIf(process.platform === "win32")("selects the owned repository below a profile with a stray marker", async () => {
    relay();
    vi.spyOn(invocationProxy, "openInvocationProxyListener").mockImplementation(async ({ admission }) => {
      const close = async () => {};
      admission?.adopt(close);
      return { port: 12001, url: "http://127.0.0.1:12001", close };
    });
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    const identity = await import("../../shared/verified-file-identity.js");
    const nativeMetadata = identity.windowsHandleMetadata;
    vi.spyOn(identity, "windowsHandleMetadata").mockImplementation((path, clock) => {
      if (!h.synthetic.test(path)) return nativeMetadata(path, clock);
      // Observe the live drive again after the async owner query. A replaced object must get a new ID.
      const [row] = windowsPathFacts.pinWindowsPaths([path]);
      if (!row?.exists || !row.volumeSerial || !row.fileId) return undefined;
      return {
        volumeSerial: row.volumeSerial, fileId: row.fileId, attributes: row.attributes,
        changeTime: clock ? row.changeTime ?? undefined : undefined,
        dev: BigInt(row.volumeSerial), ino: BigInt(row.fileId), nlink: 1n, size: 1n,
      };
    });
    const profile = String.raw`C:\Users\alice`;
    const area = winPath.join(profile, ".ave-test-tmp", "fixture", "layout");
    const root = winPath.join(area, "userrepo");
    const project = winPath.join(root, "proj");
    const sibling = winPath.join(root, "root.txt");
    const marker = winPath.join(root, ".git");
    const stray = winPath.join(profile, ".git");
    const state = winPath.join(area, "home");
    const hooks = winPath.join(project, ".githooks");
    const withoutRepository = winPath.join(area, "other-project");
    for (const directory of [project, stray, state, withoutRepository, winPath.join(marker, "objects", "info"), hooks]) onDrive(directory);
    for (const file of [winPath.join(marker, "config"), sibling, winPath.join(hooks, "pre-commit")]) onDrive(file, "file");
    h.profileRoots = [profile];
    vi.stubEnv("AVE_HOME", state);
    let enabled = true;
    configureEnclosingRepository(() => enabled);
    const gitPaths = [root, marker, marker, winPath.join(marker, "HEAD"), winPath.join(marker, "objects"),
      winPath.join(marker, "config"), winPath.join(marker, "config.worktree")];
    h.gitProbe.mockImplementation(async (_git: string, args: string[]) => args.includes("--file")
      ? { exitCode: 0, stdout: "core.hookspath\nproj/.githooks\0" }
      : { exitCode: 0, stdout: `${gitPaths.join("\r\n")}\r\n` });
    try {
      const changed = discoverEnclosingRepository(project, project);
      h.replaced.add(root.toLowerCase());
      expect(await changed).toBeUndefined();
      expect(h.gitProbe).not.toHaveBeenCalled();
      h.replaced.delete(root.toLowerCase());
      const discovered = await discoverEnclosingRepository(project, project);
      expect(discovered?.root).toBe(root);
      expect(discovered?.rows.controls).toContainEqual({ path: hooks, extent: "subtree" });
      h.gitProbe.mockClear();
      expect(await discoverEnclosingRepository(withoutRepository, withoutRepository)).toBeUndefined();
      expect(h.gitProbe).not.toHaveBeenCalled();
      const input = { ...INPUT, cwd: project,
        filesystem: { ...INPUT.filesystem, allowWrite: [project], denyWrite: [winPath.join(project, ".git")] },
        gitDiscovery: { project, vacantWriteDenies: [winPath.join(project, ".git")] },
      };
      const launch = async () => {
        const lifecycle = createContainedShellLifecycle();
        try {
          await prepareMxcShellLaunch(input, lifecycle);
          const call = vi.mocked(openMxcRequestTransport).mock.lastCall;
          if (call === undefined) throw new Error("Launch did not open a request transport");
          return call[0];
        } finally { await lifecycle.dispose(); }
      };
      const on = await launch();
      expect(on.filesystem.readonlyPaths).toEqual(expect.arrayContaining([root, hooks]));
      expect(on.filesystem.readwritePaths).toContain(marker);
      expect([...on.filesystem.readwritePaths, ...on.filesystem.readonlyPaths]).not.toContain(stray);
      expect(on.process.env).toContain(`GIT_CEILING_DIRECTORIES=${area}`);
      enabled = false;
      h.gitProbe.mockClear();
      const off = await launch();
      expect(h.gitProbe).not.toHaveBeenCalled();
      expect(off.process.env).toContain(`GIT_CEILING_DIRECTORIES=${root}`);
      expect([...off.filesystem.readwritePaths, ...off.filesystem.readonlyPaths]).not.toContain(marker);
      const baseline = new URL("../../permissions/__tests__/fixtures/mxc-shell-baseline.json", import.meta.url);
      expect(JSON.stringify(off)).toBe(readFileSync(baseline, "utf8"));
    } finally {
      configureEnclosingRepository(() => false);
      h.profileRoots = undefined;
      h.gitProbe.mockReset();
      vi.unstubAllEnvs();
    }
  });
  it.runIf(process.platform === "win32").each(["ordinary", "protected scan"] as const)(
    "keeps the enclosing repository outside %s discovery",
    async (mode) => {
      relay();
      configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-git-policy-")));
      const parent = join(root, "repo");
      const cwd = join(parent, "project");
      const profile = join(root, "profile");
      const marker = join(parent, ".git");
      const localMarker = join(cwd, ".git");
      mkdirSync(cwd, { recursive: true });
      mkdirSync(marker);
      mkdirSync(profile);
      vi.stubEnv("USERPROFILE", profile);
      vi.stubEnv("HOME", profile);
      const lifecycle = createContainedShellLifecycle();
      try {
        const launch = await prepareMxcShellLaunch({
          ...INPUT, cwd,
          env: {
            ...INPUT.env, Git_Dir: marker, git_Work_Tree: parent, gIt_CoMmOn_DiR: marker,
            Git_Discovery_Across_FileSystem: "1", git_ceiling_directories: root, GIT_Ceiling_Directories: cwd,
          },
          filesystem: { ...INPUT.filesystem, allowWrite: [cwd], denyWrite: [localMarker] },
          gitDiscovery: { project: cwd, vacantWriteDenies: [localMarker] },
          ...(mode === "protected scan" ? { protectedReadScan: { deadline: Number.POSITIVE_INFINITY } } : {}),
        }, lifecycle);
        const request = decodeRequest(launch.argv);
        const env = request.process.env as string[];
        expect(env.filter(entry => /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|DISCOVERY_ACROSS_FILESYSTEM|CEILING_DIRECTORIES)=/iu.test(entry)))
          .toEqual([`GIT_CEILING_DIRECTORIES=${parent}`]);
        expect(env.some(entry => /^GIT_CONFIG_KEY_[0-9]+=safe[.]directory$/iu.test(entry))).toBe(false);
        expect(request.filesystem.readwritePaths).toEqual([cwd]);
        expect(request.filesystem.readonlyPaths).toContain(localMarker);
        expect(request.filesystem.readonlyPaths).not.toContain(parent);
        expect(request.filesystem.readonlyPaths).not.toContain(marker);
        renameSync(marker, join(parent, "moved"));
        expect(() => launch.activate()).not.toThrow();
      } finally {
        try { await lifecycle.dispose(); }
        finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); }
      }
    },
  );

  it.runIf(process.platform === "win32")("launches a drive-root project without a Git ceiling", async () => {
    relay();
    vi.spyOn(windowsDriveLocality, "queryDriveIdentity").mockReturnValue({ local: true });
    const lifecycle = createContainedShellLifecycle();
    try {
      const launch = await prepareMxcShellLaunch({
        ...INPUT,
        gitDiscovery: { project: winPath.parse(WS).root, vacantWriteDenies: [] },
      }, lifecycle);
      const env = decodeRequest(launch.argv).process.env as string[];
      expect(env.some(entry => /^GIT_CEILING_DIRECTORIES=/iu.test(entry))).toBe(false);
    } finally {
      await lifecycle.dispose();
    }
  });

  it.each([undefined, "", "relative", "C:\\work\\bad\0name", "C:\\work\\bad\ud800name"])("refuses required ceiling %j at serialization", ceiling => {
    expect(() => buildMxcShellRequest({
      ...INPUT,
      grants: { readwrite: [WS], readonly: [], denied: [] },
      proxyUrl: "http://127.0.0.1:60080",
      gitDiscovery: { ceiling },
    })).toThrow(t("sandboxPolicy.windowsGitDiscoveryCeilingRefused", { path: ceiling ?? "" }));
  });

  it.runIf(process.platform === "win32")("closes the files of saved rules, or names the rule it cannot hold, and closes nothing for a parser", async () => {
    relay();
    vi.spyOn(windowsDriveLocality, "queryDriveIdentity").mockReturnValue({ local: true });
    for (const name of ["key.txt", "keep.txt"]) onDrive(winPath.join(WS, name), "file");
    const launched = async (over: Partial<PrepareMxcShellLaunchInput>) => {
      const lifecycle = createContainedShellLifecycle();
      try {
        const launch = await prepareMxcShellLaunch({ ...INPUT, ...over }, lifecycle);
        return { filesystem: decodeRequest(launch.argv).filesystem, closed: launch.closedFiles };
      } finally { await lifecycle.dispose(); }
    };
    const rules = (...patterns: readonly string[]) => savedFileDenies(WS, patterns.map(pattern => ({ pattern, action: "deny" as const })));
    const { filesystem, closed } = await launched({ savedFileDenies: rules("Read(key.txt)", "Edit(keep.txt)") });
    expect(filesystem.deniedPaths.map((path: string) => path.toLowerCase())).toEqual([winPath.join(WS, "key.txt").toLowerCase()]);
    expect(filesystem.readonlyPaths.map((path: string) => path.toLowerCase())).toContain(winPath.join(WS, "keep.txt").toLowerCase());
    expect(closed.map(({ rule }) => rule)).toEqual(["Read(key.txt)", "Edit(keep.txt)"]);
    const parser = await launched({ savedFileDenies: rules("Read(key.txt)"), rowScope: [WS] });
    expect([parser.filesystem.deniedPaths ?? [], parser.closed]).toEqual([[], []]);
    expect((await launched({ savedFileDenies: rules("Read(//server/share/key.txt)", "Read(key.txt)") })).closed.map(({ rule }) => rule)).toEqual(["Read(key.txt)"]);
    // A place that the container cannot take stops a command only when it lies in one of the command's folders.
    const inside = winPath.join(WS, "aux.txt"), outside = winPath.join(winPath.dirname(WS), "elsewhere", "aux.txt");
    for (const path of [inside, outside]) onDrive(path, "file");
    const beside = await launched({ savedFileDenies: rules(`Read(${outside.replaceAll("\\", "/")})`, "Read(key.txt)") });
    expect(beside.closed.map(({ rule }) => rule)).toEqual(["Read(key.txt)"]);
    await expect(launched({ savedFileDenies: rules("Read(aux.txt)") })).rejects.toThrow("Read(aux.txt)");
  });

  it.runIf(process.platform === "win32")("refuses a project whose parent would split the Git ceiling", async () => {
    relay();
    vi.spyOn(windowsDriveLocality, "queryDriveIdentity").mockReturnValue({ local: true });
    const cwd = String.raw`C:\work\ancestor;other\project`;
    onDrive(cwd);
    const lifecycle = createContainedShellLifecycle();
    try {
      await expect(prepareMxcShellLaunch({
        ...INPUT, cwd,
        filesystem: { ...INPUT.filesystem, allowWrite: [cwd] },
        gitDiscovery: { project: cwd, vacantWriteDenies: [] },
      }, lifecycle)).rejects.toThrow(t("sandboxPolicy.windowsGitDiscoveryCeilingRefused", { path: winPath.dirname(cwd) }));
      expect(openMxcRequestTransport).not.toHaveBeenCalled();
    } finally {
      await lifecycle.dispose();
    }
  });

  it.runIf(process.platform === "win32")("measures discovery from the physical project behind an alias", () => {
    vi.spyOn(windowsDriveLocality, "queryDriveIdentity").mockReturnValue({ local: true });
    const alias = String.raw`C:\work\aliases\project`;
    const parent = String.raw`C:\work\parent`;
    const project = winPath.join(parent, "project");
    const interior = winPath.join(project, "sub");
    const cwd = winPath.join(interior, "cwd");
    onDrive(cwd);
    onDrive(alias, "link", project);
    const cwdAlias = winPath.join(parent, "cwd-alias");
    onDrive(cwdAlias, "link", cwd);
    const physicalProject = admitMxcGitDiscoveryProject(alias, cwdAlias);
    expect(physicalProject).toBe(project);
    if (physicalProject === undefined) throw new Error("Fixture project was outside discovery");
    const onCeiling = vi.fn();
    const measured = measureMxcGitMarkers({
      project: physicalProject, cwd, onCeiling, vacantWriteDenies: [], independentWriteDenies: [],
    });
    expect(onCeiling).toHaveBeenCalledExactlyOnceWith(parent);
    expect(measured.protectedMarkers).toEqual([parent, winPath.dirname(parent), winPath.parse(parent).root]
      .map(directory => winPath.join(directory, ".git")));
    expect(measured.markers.map(marker => marker.path)).toEqual([cwd, project, interior].map(directory => winPath.join(directory, ".git")));
  });

  it.runIf(process.platform === "win32")("localizes refusals for an unresolved project or working directory", () => {
    vi.spyOn(windowsDriveLocality, "queryDriveIdentity").mockReturnValue({ local: true });
    const missing = winPath.join(WS, "missing");
    expect(() => admitMxcGitDiscoveryProject(missing, WS))
      .toThrow(t("sandboxPolicy.windowsGitDiscoveryParentRefused", { path: missing }));
    expect(() => admitMxcGitDiscoveryProject(WS, missing))
      .toThrow(t("sandboxPolicy.windowsGitDiscoveryParentRefused", { path: missing }));
  });

  it.runIf(process.platform === "win32")("omits discovery for a resolved working directory outside the project", () => {
    vi.spyOn(windowsDriveLocality, "queryDriveIdentity").mockReturnValue({ local: true });
    const cwd = winPath.join(winPath.dirname(WS), "elsewhere");
    onDrive(cwd);
    expect(admitMxcGitDiscoveryProject(WS, cwd)).toBeUndefined();
    const onCeiling = vi.fn();
    expect(measureMxcGitMarkers({
      project: WS, cwd, onCeiling, vacantWriteDenies: [], independentWriteDenies: [],
    })).toEqual({ markers: [], protectedMarkers: [] });
    expect(onCeiling).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "win32")("refuses the replacement already present at the first policy snapshot", async () => {
    relay();
    const admitted = captureShellWorkingDirectoryIdentity(WS);
    if (admitted === undefined) throw new Error("Fixture cwd was not admitted");
    h.replaced.add(windowsPathFacts.windowsPathKey(WS));
    const lifecycle = createContainedShellLifecycle();
    try {
      await expect(prepareMxcShellLaunch({ ...INPUT, assertWorkingDirectory: () => {
        if (!matchesShellWorkingDirectoryIdentity(WS, admitted)) throw new Error("Working directory admission changed");
      } }, lifecycle)).rejects.toThrow("Working directory admission changed");
      expect(h.openRelay).not.toHaveBeenCalled();
    } finally {
      await lifecycle.dispose();
    }
  });

  it.each(["target", "ancestor"] as const)("refuses a stable %s replacement made after ranking", async replacement => {
    const lifecycle = createContainedShellLifecycle();
    relay();
    h.afterRanking.mockImplementationOnce(() => {
      h.replaced.add((replacement === "target" ? WS : winPath.dirname(WS)).toLowerCase());
    });
    try {
      const input = { ...INPUT, filesystem: { ...INPUT.filesystem, allowWrite: [], allowRead: [WS] } };
      await expect(prepareMxcShellLaunch(input, lifecycle)).rejects.toThrow(/filesystem grant changed/iu);
      expect(h.openRelay).not.toHaveBeenCalled();
    } finally { await lifecycle.dispose(); }
  });
  it.each(["HOME", "command", "grant"] as const)("refuses a prepared launch after its %s proof changes", async change => {
    const lifecycle = createContainedShellLifecycle();
    const preparing = deferred<void>();
    const resume = deferred<void>();
    const home = String.raw`C:\private\home`;
    onDrive(home);
    relay();
    const inherited = h.openRelay.getMockImplementation();
    if (!inherited) throw new Error("Missing relay fixture");
    h.openRelay.mockImplementation(async (...args) => {
      const opened = await inherited(...args);
      preparing.resolve();
      await resume.promise;
      return opened;
    });
    let live = true;
    h.assertHome.mockImplementation(() => { if (!live && change === "HOME") throw new Error("HOME proof expired"); });
    const assertCommand = () => { if (!live && change === "command") throw new Error("command proof expired"); };
    try {
      const pending = prepareMxcShellLaunch({ ...INPUT, sandboxHome: home, ...{ assertCommand } }, lifecycle);
      await preparing.promise;
      live = false;
      if (change === "grant") h.drive.delete(WS.toLowerCase());
      resume.resolve();
      await expect(pending.then(launch => launch.activate())).rejects.toThrow(/proof expired|grant changed|target identity changed|working directory identity/iu);
    } finally { h.assertHome.mockReset(); await lifecycle.dispose(); }
  });

  it("refuses activation after a read grant moves during request transport setup", async () => {
    relay();
    const read = String.raw`C:\work\reading`;
    const replacement = String.raw`C:\work\replacement`;
    onDrive(read);
    onDrive(replacement);
    h.afterTransport = () => { onDrive(read, "link", replacement); };
    const lifecycle = createContainedShellLifecycle();
    try {
      const launch = await prepareMxcShellLaunch({
        ...INPUT,
        filesystem: { ...INPUT.filesystem, allowRead: [read] },
      }, lifecycle);
      expect(() => launch.activate()).toThrow();
      expect(h.openRelay.mock.calls[0]?.[1].acceptsConnections()).toBe(false);
    } finally {
      h.afterTransport = undefined;
      await lifecycle.dispose();
    }
  });
  it.runIf(process.platform === "win32")("refuses each policy write of a piped launch when a granted directory is replaced at the same path", async () => {
    relay();
    const release = vi.fn(async () => {});
    const pipe = vi.spyOn(policyPipe, "openMxcPolicyPipe").mockResolvedValue({ bindChild: () => {}, release });
    const read = String.raw`C:\work\reading`;
    onDrive(read);
    h.afterTransport = () => { h.replaced.add(read.toLowerCase()); };
    const lifecycle = createContainedShellLifecycle();
    try {
      const launch = await prepareMxcShellLaunch({
        ...INPUT,
        commandLine: "x".repeat(25_000),
        filesystem: { ...INPUT.filesystem, allowRead: [read] },
      }, lifecycle);
      expect(launch.argv[1]).toBe("--config");
      launch.activate();
      const admission = pipe.mock.calls[0]?.[2];
      if (typeof admission !== "object") throw new Error("missing policy admission");
      expect(() => admission.assertBeforeRelease?.()).toThrow("Target identity changed");
      expect(await lifecycle.dispose()).toEqual([]);
      expect(h.closeRelay).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
      expect(await probePort(launch.proxyPort)).toBe("refused");
    } finally {
      h.afterTransport = undefined;
      h.replaced.clear();
      await lifecycle.dispose();
    }
  });
  describe.runIf(process.platform === "win32").each(["NTFS", null])("a change between preparation and release on a volume named %s", (fileSystem) => {
    const pattern = `${WS}\\**\\*.pem`;
    const changes: ReadonlyArray<readonly [string, { denyRead?: string[]; denyWrite?: string[] }, () => void, string]> = [
      ["a missing denied name appears", { denyWrite: [`${WS}\\.envrc`] }, () => onDrive(`${WS}\\.envrc`, "file"), "Target identity changed"],
      ["a new file matches a closed pattern", { denyRead: [pattern] }, () => { onDrive(`${WS}\\keys\\new.pem`, "file"); later(`${WS}\\keys`); }, "Target identity changed"],
      ["a new link matches a closed pattern", { denyRead: [pattern] },
        () => { onDrive(`${WS}\\keys\\linked.pem`, "link", String.raw`C:\elsewhere`); later(`${WS}\\keys`); }, "Windows sandbox obligations cannot be enforced"],
      ["the user closes a folder", {}, () => h.userDenies.mockReturnValue([`${WS}\\keys`]), "Target identity changed"],
      ["a folder above the grant is replaced", {}, () => h.replaced.add(winPath.dirname(WS).toLowerCase()), "Target identity changed"],
    ];
    const prepare = async (piped: boolean, denies: { denyRead?: string[]; denyWrite?: string[] }, lifecycle: ReturnType<typeof createContainedShellLifecycle>) => {
      h.fileSystem = fileSystem;
      relay();
      onDrive(`${WS}\\keys`);
      onDrive(String.raw`C:\elsewhere`);
      return prepareMxcShellLaunch({ ...INPUT, ...(piped ? { commandLine: "x".repeat(25_000) } : {}),
        filesystem: { ...INPUT.filesystem, ...denies } }, lifecycle);
    };
    afterEach(() => { h.userDenies.mockReturnValue([]); });

    it.each(changes)("refuses each policy write of a piped launch when %s", async (_name, denies, change, refusal) => {
      const pipe = vi.spyOn(policyPipe, "openMxcPolicyPipe").mockResolvedValue({ bindChild: () => {}, release: async () => {} });
      const lifecycle = createContainedShellLifecycle();
      try {
        const launch = await prepare(true, denies, lifecycle);
        launch.activate();
        const admission = pipe.mock.calls[0]?.[2];
        if (typeof admission !== "object") throw new Error("missing policy admission");
        expect(() => admission.assertBeforeRelease?.()).not.toThrow();
        change();
        expect(() => admission.assertBeforeRelease?.()).toThrow(refusal);
        expect(() => admission.assertBeforeRelease?.()).toThrow(refusal);
      } finally { await lifecycle.dispose(); }
    });

    it.each(changes)("refuses activation of an inline launch when %s", async (_name, denies, change, refusal) => {
      const lifecycle = createContainedShellLifecycle();
      try {
        const launch = await prepare(false, denies, lifecycle);
        expect(launch.argv[1]).toBe("--config-base64");
        change();
        expect(() => launch.activate()).toThrow(refusal);
      } finally { await lifecycle.dispose(); }
    });
  });
  describe.runIf(process.platform === "win32")("the check before a release", () => {
    const pem = `${WS}\\**\\*.pem`;
    const keys = `${WS}\\keys`;
    beforeEach(() => { h.fileSystem = "NTFS"; });
    // Each release of a prepared piped launch, and how often the policy was ranked so far.
    const withRelease = async (input: Partial<PrepareMxcShellLaunchInput>, use: (release: () => number) => void): Promise<void> => {
      relay();
      onDrive(keys);
      const pipe = vi.spyOn(policyPipe, "openMxcPolicyPipe").mockResolvedValue({ bindChild: () => {}, release: async () => {} });
      const lifecycle = createContainedShellLifecycle();
      try {
        const launch = await prepareMxcShellLaunch({ ...INPUT, commandLine: "x".repeat(25_000),
          filesystem: { ...INPUT.filesystem, denyRead: [pem] }, ...input }, lifecycle);
        launch.activate();
        const admission = pipe.mock.calls[0]?.[2];
        if (typeof admission !== "object") throw new Error("missing policy admission");
        use(() => { admission.assertBeforeRelease?.(); return h.afterRanking.mock.calls.length; });
      } finally { await lifecycle.dispose(); }
    };

    it("does not rank or list again while nothing changed, and reads the recorded paths in one batch", async () => {
      await withRelease({}, release => {
        const listed = h.listed.length;
        const pin = vi.spyOn(windowsPathFacts, "pinWindowsPaths");
        expect([release(), release()]).toEqual([1, 1]);
        expect(h.listed).toHaveLength(listed);
        expect(pin.mock.calls.filter(([, options]) => options?.batch)).toHaveLength(2);
      });
    });

    it("ranks once more for each release after a folder changed without a new match", async () => {
      await withRelease({}, release => {
        expect(release()).toBe(1);
        onDrive(`${keys}\\output.log`, "file");
        later(keys);
        expect([release(), release()]).toEqual([2, 3]);
        h.changed.set(keys.toLowerCase(), h.settled + 1n);
        expect([release(), release()]).toEqual([4, 4]);
      });
    });

    it("finds a second change in the clock tick of the first", async () => {
      h.changed.set(keys.toLowerCase(), BigInt(Date.now()) * 1_000_000n);
      await withRelease({}, release => {
        expect(release()).toBe(2);
        onDrive(`${keys}\\new.pem`, "file");
        expect(release).toThrow("Target identity changed");
      });
    });

    it.each([["a folder time cannot be read", () => h.changed.set(keys.toLowerCase(), 0n)],
      ["the volume is not NTFS", () => { h.fileSystem = "exFAT"; }]] as const)("ranks for every release when %s", async (_name, arrange) => {
      arrange();
      await withRelease({}, release => {
        expect([release(), release()]).toEqual([2, 3]);
        onDrive(`${keys}\\new.pem`, "file");
        expect(release).toThrow("Target identity changed");
      });
    });

    it("ranks again when a path cannot be read for the check, and refuses when the helper does not answer", async () => {
      await withRelease({}, release => {
        const pin = vi.spyOn(windowsPathFacts, "pinWindowsPaths");
        pin.mockImplementationOnce(() => { throw Object.assign(new Error("unreadable path"), { status: 4 }); });
        expect(release()).toBe(2);
        pin.mockImplementationOnce(() => { throw windowsPathKindHelperUnavailable("Path facts unavailable", "EIO"); });
        expect(release).toThrow("Path facts unavailable");
      });
    });

    it("refuses when a granted folder is renamed in letter case alone", async () => {
      const shared = String.raw`C:\work\shared`;
      onDrive(shared);
      await withRelease({ filesystem: { ...INPUT.filesystem, allowRead: [shared] } }, release => {
        expect(release()).toBe(1);
        onDrive(String.raw`C:\work\Shared`);
        expect(release).toThrow("Target identity changed");
      });
    });

    it("refuses when a granted folder that was missing appears", async () => {
      const added = String.raw`C:\work\added`;
      await withRelease({ filesystem: { ...INPUT.filesystem, allowRead: [added] } }, release => {
        expect(release()).toBe(1);
        onDrive(added);
        expect(release).toThrow("Target identity changed");
      });
    });

    it("finds a match in a listed link that became a folder in place", async () => {
      const link = `${WS}\\linked`;
      onDrive(String.raw`C:\elsewhere`);
      onDrive(link, "link", String.raw`C:\elsewhere`);
      await withRelease({}, release => {
        expect(release()).toBe(1);
        onDrive(link);
        onDrive(`${link}\\new.pem`, "file");
        later(link);
        expect(release).toThrow("Target identity changed");
      });
    });

    it("refuses a grant whose link leads elsewhere", async () => {
      const alias = String.raw`C:\work\alias`;
      for (const name of ["first", "second"]) onDrive(`C:\\work\\${name}`);
      onDrive(alias, "link", String.raw`C:\work\first`);
      await withRelease({ filesystem: { ...INPUT.filesystem, allowRead: [alias] } }, release => {
        expect(release()).toBe(1);
        onDrive(alias, "link", String.raw`C:\work\second`);
        expect(release).toThrow("Target identity changed");
      });
    });

    describe("with a repository around the project handed over", () => {
      const root = String.raw`C:\work`;
      const store = `${root}\\.git`;
      const repository = { root, marker: store, markerFile: false, gitdir: store, common: store, movementPins: [], verify: () => {},
        rows: { writableRoots: [], readonlyCarrier: undefined, controls: [], fileSlots: [], subtreeSlots: [] } };
      const handedOver = { filesystem: INPUT.filesystem, gitDiscovery: { project: WS, vacantWriteDenies: [] }, enclosingRepository: repository };
      beforeEach(() => {
        onDrive(store);
        vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
      });
      const hold = () => {
        const lost: Array<() => void> = [];
        const release = vi.fn(async () => {});
        return { lost, release, held: { isHeld: () => true, onLoss: (run: () => void) => { lost.push(run); return () => {}; }, release } as unknown as windowsPathFacts.HeldWindowsDirectory };
      };

      it("ranks once, checks that policy under the directory holds, and ends the launch when a hold is lost", async () => {
        const { lost, release, held } = hold();
        vi.spyOn(windowsPathFacts, "holdWindowsDirectory").mockResolvedValue(held);
        const onEnclosingHoldLoss = vi.fn();
        await withRelease({ ...handedOver, onEnclosingHoldLoss }, next => {
          expect(next()).toBe(1);
          expect(lost).toHaveLength(1);
          lost[0]?.();
          expect(onEnclosingHoldLoss).toHaveBeenCalledOnce();
        });
        expect(release).toHaveBeenCalledOnce();
      });

      it("finds a change made before the directories were held", async () => {
        const { lost, release, held } = hold();
        vi.spyOn(windowsPathFacts, "holdWindowsDirectory").mockImplementation(async () => { h.replaced.add(WS.toLowerCase()); return held; });
        await expect(withRelease(handedOver, next => { next(); })).rejects.toThrow();
        expect(lost).toHaveLength(0);
        expect(release).toHaveBeenCalledOnce();
      });
    });

    it("refuses when the project's own Git marker is gone", async () => {
      onDrive(`${WS}\\.git`);
      await withRelease({ filesystem: INPUT.filesystem, gitDiscovery: { project: WS, vacantWriteDenies: [] } }, release => {
        expect(release()).toBe(1);
        h.drive.delete(`${WS}\\.git`.toLowerCase());
        later(WS);
        expect(release).toThrow("Target identity changed");
      });
    });
  });
  it.runIf(process.platform === "win32")("refuses activation of an inline launch when a granted directory is replaced at the same path", async () => {
    relay();
    const read = String.raw`C:\work\reading`;
    onDrive(read);
    h.afterTransport = () => { h.replaced.add(read.toLowerCase()); };
    const lifecycle = createContainedShellLifecycle();
    try {
      const launch = await prepareMxcShellLaunch({ ...INPUT, filesystem: { ...INPUT.filesystem, allowRead: [read] } }, lifecycle);
      expect(launch.argv[1]).toBe("--config-base64");
      expect(() => launch.activate()).toThrow("Target identity changed");
      expect(h.openRelay.mock.calls[0]?.[1].acceptsConnections()).toBe(false);
    } finally {
      h.afterTransport = undefined;
      h.replaced.clear();
      await lifecycle.dispose();
    }
  });
  it("checks the HOME and the declared state of each launch pass in one decision", async () => {
    relay();
    const owner = {};
    const seen: Array<[string, unknown]> = [];
    h.observe = (check) => { seen.push([check, decisionMemo(owner)]); };
    const lifecycle = createContainedShellLifecycle();
    try {
      await prepareMxcShellLaunch(INPUT, lifecycle);
    } finally {
      h.observe = undefined;
      await lifecycle.dispose();
    }
    const final = seen.slice(-2);
    expect(final.map(([check]) => check)).toEqual(["home", "declared"]);
    expect(final[0]?.[1]).toBe(final[1]?.[1]);
  });

  it.runIf(process.platform === "win32")("batches admission and post-ranking pins with one drive query per seal observation", async () => {
    relay();
    const denied = winPath.join(WS, "control");
    const pin = vi.spyOn(windowsPathFacts, "pinWindowsPaths");
    const query = vi.spyOn(windowsDriveLocality, "queryDriveIdentity").mockReturnValue({ local: true });
    const starts: Array<{ pins: number; queries: number }> = [];
    h.observe = (check) => {
      if (check === "home") starts.push({ pins: pin.mock.calls.length, queries: query.mock.calls.length });
    };
    const lifecycle = createContainedShellLifecycle();
    try {
      const launch = await prepareMxcShellLaunch({ ...INPUT, filesystem: { ...INPUT.filesystem, denyWrite: [denied] } }, lifecycle);
      launch.activate();
      expect(starts).toHaveLength(2);
      const ends = [...starts.slice(1), { pins: pin.mock.calls.length, queries: query.mock.calls.length }];
      const endAt = (index: number) => { const end = ends[index]; if (!end) throw new Error("missing observation end"); return end; };
      for (const [index, { pins }] of starts.entries()) {
        const batches = pin.mock.calls.slice(pins, endAt(index).pins);
        expect(batches.map(([, options]) => options)).toEqual([undefined, { batch: true }]);
        for (const [paths] of batches) expect(paths).toEqual(expect.arrayContaining([WS, denied]));
      }
      expect(starts.map(({ queries }, index) => query.mock.calls.slice(queries, endAt(index).queries)
        .filter(([drive]) => drive === "C:").length)).toEqual([1, 1]);
    } finally {
      h.observe = undefined;
      await lifecycle.dispose();
    }
  });

  it.runIf(process.platform === "win32")("refuses admission when the helper fails at the activation seal observation", async () => {
    const observation = 2;
    relay();
    const pin = vi.spyOn(windowsPathFacts, "pinWindowsPaths");
    let checks = 0;
    h.observe = (check) => {
      if (check === "home" && ++checks === observation) {
        pin.mockImplementationOnce(() => { throw windowsPathKindHelperUnavailable("Path facts unavailable", "EIO"); });
      }
    };
    const lifecycle = createContainedShellLifecycle();
    try {
      const filesystem = { ...INPUT.filesystem, denyWrite: [winPath.join(WS, "control")] };
      const launch = await prepareMxcShellLaunch({ ...INPUT, filesystem }, lifecycle);
      expect(() => launch.activate()).toThrow(ObligationRefusedError);
      expect(checks).toBe(observation);
      expect(h.openRelay.mock.calls[0]?.[1].acceptsConnections()).toBe(false);
    } finally {
      h.observe = undefined;
      await lifecycle.dispose();
    }
  });

  it("marks parser preparation through the final seal verification", async () => {
    relay();
    const markParserTiming = vi.fn();
    const lifecycle = createContainedShellLifecycle();
    try {
      const launch = await prepareMxcShellLaunch({ ...INPUT, markParserTiming }, lifecycle);
      expect(markParserTiming.mock.calls.flat()).toEqual([
        "launcher-verified", "sandbox-prep", "egress-prep", "dispatch-verified", "inline-policy-ready",
      ]);
      launch.activate();
      expect(markParserTiming).toHaveBeenLastCalledWith("seal-verified-at-activation");
    } finally {
      await lifecycle.dispose();
    }
  });

  describe("a launch's warm path-facts session", () => {
    const read = String.raw`C:\work\reading`;
    type PolicyOptions = Parameters<typeof policyPipe.openMxcPolicyPipe>[2];
    // Every pin the launch makes, in order, and whether it ran inside the warm session.
    const launchPins = async (session: boolean, afterPrepare?: () => void, assertCommand?: () => void, assertSpawnDirectory?: () => void) => {
      relay();
      warm.absent = !session;
      let policy: PolicyOptions;
      const pipe = vi.spyOn(policyPipe, "openMxcPolicyPipe").mockImplementation(async (_bytes, _pipe, options) => {
        policy = options;
        return { bindChild: () => {}, release: async () => {} };
      });
      const realPin = windowsPathFacts.pinWindowsPaths;
      const pins: Array<{ paths: string[]; warm: boolean }> = [];
      const pin = vi.spyOn(windowsPathFacts, "pinWindowsPaths").mockImplementation((paths, options) => {
        pins.push({ paths: [...paths], warm: warm.depth > 0 });
        if (warm.dead && warm.depth > 0) throw windowsPathKindHelperUnavailable("Windows path facts helper session is closed");
        return realPin(paths, options);
      });
      onDrive(read);
      const lifecycle = createContainedShellLifecycle();
      const outcome = (effect: () => unknown): string => {
        try { effect(); return "ok"; } catch (error) { return error instanceof Error ? `${error.name}: ${error.message}` : String(error); }
      };
      try {
        const launch = await prepareMxcShellLaunch({
          ...INPUT,
          commandLine: "x".repeat(25_000),
          filesystem: { ...INPUT.filesystem, allowRead: [read] },
          ...(assertCommand ? { assertCommand } : {}),
        }, lifecycle);
        expect(launch.argv[1]).toBe("--config");
        expect(policy).toBeTypeOf("object");
        afterPrepare?.();
        const activation = outcome(() => launch.activate(assertSpawnDirectory));
        const release = outcome(() => typeof policy === "object" ? policy.assertBeforeRelease?.() : undefined);
        return { pins, activation, release };
      } finally {
        await lifecycle.dispose();
        pin.mockRestore();
        pipe.mockRestore();
        h.openRelay.mockClear();
      }
    };
    afterEach(() => {
      warm.absent = false;
      warm.dead = false;
      h.replaced.clear();
    });

    it.runIf(process.platform === "win32")("runs every seal pin inside the session, the same pins in the same order as without it", async () => {
      const cold = await launchPins(false);
      const held = await launchPins(true);
      expect(cold.pins.length).toBeGreaterThan(0);
      expect(cold.pins.some(pin => pin.warm)).toBe(false);
      expect(held.pins.map(pin => pin.paths)).toEqual(cold.pins.map(pin => pin.paths));
      expect(held.pins.filter(pin => !pin.warm)).toEqual([]);
      expect([held.activation, held.release]).toEqual([cold.activation, cold.release]);
      expect([held.activation, held.release]).toEqual(["ok", "ok"]);
    });

    it.runIf(process.platform === "win32")("runs the dispatch liveness pins inside the session too, in the same order", async () => {
      const command = String.raw`C:\work\command`;
      onDrive(command);
      const assertCommand = () => { windowsPathFacts.pinWindowsPaths([command]); };
      const cold = await launchPins(false, undefined, assertCommand);
      const held = await launchPins(true, undefined, assertCommand);
      const commandPins = cold.pins.filter(pin => pin.paths.includes(command)).length;
      expect(commandPins).toBeGreaterThan(1);
      expect(held.pins.map(pin => pin.paths)).toEqual(cold.pins.map(pin => pin.paths));
      expect(held.pins.filter(pin => !pin.warm)).toEqual([]);
      expect([held.activation, held.release]).toEqual([cold.activation, cold.release]);
    });

    it.runIf(process.platform === "win32")("runs the shell's spawn-directory check at activation inside the session, in the same order", async () => {
      const spawnDirectory = String.raw`C:\work\spawn`;
      onDrive(spawnDirectory);
      const assertSpawnDirectory = () => { windowsPathFacts.pinWindowsPaths([spawnDirectory]); };
      const cold = await launchPins(false, undefined, undefined, assertSpawnDirectory);
      const held = await launchPins(true, undefined, undefined, assertSpawnDirectory);
      expect(cold.pins.filter(pin => pin.paths.includes(spawnDirectory))).toHaveLength(1);
      expect(held.pins.map(pin => pin.paths)).toEqual(cold.pins.map(pin => pin.paths));
      expect(held.pins.filter(pin => !pin.warm)).toEqual([]);
      expect([held.activation, held.release]).toEqual([cold.activation, cold.release]);
    });

    it.runIf(process.platform === "win32")("refuses a granted directory replaced after the build exactly as without the session", async () => {
      const replace = () => { h.replaced.add(read.toLowerCase()); };
      const cold = await launchPins(false, replace);
      h.replaced.clear();
      const held = await launchPins(true, replace);
      expect(cold.release).toMatch(/Target identity changed/u);
      expect([held.activation, held.release]).toEqual([cold.activation, cold.release]);
      expect(held.pins.map(pin => pin.paths)).toEqual(cold.pins.map(pin => pin.paths));
      expect(held.pins.filter(pin => !pin.warm)).toEqual([]);
    });

    it.runIf(process.platform === "win32")("asks for the watched folders at activation inside the session", async () => {
      relay();
      configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-shell-watch-")));
      const cwd = join(root, "project");
      const home = join(root, "home");
      mkdirSync(cwd);
      mkdirSync(home);
      vi.stubEnv("AVE_HOME", home);
      const children = [join(cwd, ".ave", "commands"), join(cwd, ".ave", "hooks")];
      const lifecycle = createContainedShellLifecycle();
      try {
        const launch = await prepareMxcShellLaunch({ ...INPUT, cwd,
          filesystem: { ...INPUT.filesystem, allowWrite: [cwd], denyWrite: children, requiredWriteDenies: children },
          exists: (path) => existsSync(path) || path.endsWith("wxc-exec.exe"),
        }, lifecycle);
        const realPin = windowsPathFacts.pinWindowsPaths;
        const inSession: boolean[] = [];
        vi.spyOn(windowsPathFacts, "pinWindowsPaths").mockImplementation((paths, options) => {
          inSession.push(warm.depth > 0);
          return realPin(paths, options);
        });
        launch.activate();
        expect(watchedProtectedRows()).toEqual(expect.arrayContaining(children));
        expect(inSession.length).toBeGreaterThan(children.length);
        expect(inSession).not.toContain(false);
      } finally {
        await lifecycle.dispose();
        rmSync(root, { recursive: true, force: true });
      }
    });

    describe.runIf(process.platform === "win32")("with real session pins", () => {
      let root: string;
      beforeEach(() => {
        configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
        root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-shell-session-")));
        return async () => {
          warm.entry = undefined;
          await _retireWindowsRuntimePathFactsForTest(AbortSignal.timeout(5_000)).catch(() => {});
          rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        };
      });

      const launchIn = async (entry: string | undefined) => {
        relay();
        warm.absent = entry === undefined;
        warm.entry = entry;
        const cwd = join(root, "project");
        mkdirSync(cwd, { recursive: true });
        let policy: PolicyOptions;
        vi.spyOn(policyPipe, "openMxcPolicyPipe").mockImplementation(async (_bytes, _pipe, options) => {
          policy = options;
          return { bindChild: () => {}, release: async () => {} };
        });
        const lifecycle = createContainedShellLifecycle();
        const runs = h.pathHelperRuns;
        let decision = "started";
        try {
          const launch = await prepareMxcShellLaunch({ ...INPUT, cwd, commandLine: "x".repeat(25_000),
            filesystem: { ...INPUT.filesystem, allowWrite: [cwd] } }, lifecycle);
          launch.activate();
          if (typeof policy !== "object") throw new Error("The launch opened no policy pipe");
          policy.assertBeforeRelease?.();
        } catch (error) {
          decision = String(error);
        } finally {
          await lifecycle.dispose();
        }
        return { decision, helperRuns: h.pathHelperRuns - runs };
      };

      it("rechecks the grant locally without separate helper runs", async () => {
        const alone = await launchIn(undefined);
        expect(alone.decision).toBe("started");
        expect(alone.helperRuns).toBeGreaterThan(1);
        const read = vi.spyOn(localFacts, "readLocalWindowsFacts");
        try {
          expect(await launchIn(import.meta.filename)).toEqual({ decision: "started", helperRuns: 0 });
          expect(read.mock.calls.filter(([, args]) => args.includes(join(root, "project"))).length).toBeGreaterThan(1);
        } finally {
          read.mockRestore();
        }
      });

      it.each(["garbled", "expired"])("refuses a %s native pin without replaying it", async fault => {
        const original = localFacts.readLocalWindowsFacts;
        const now = performance.now.bind(performance);
        let offset = 0;
        const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + offset);
        const read = vi.spyOn(localFacts, "readLocalWindowsFacts").mockImplementation((...args) => {
          if (fault === "garbled") return Buffer.from("invalid");
          const result = original(...args);
          offset += 60_000;
          return result;
        });
        try {
          const launch = await launchIn(import.meta.filename);
          expect(read).toHaveBeenCalled();
          expect(launch.helperRuns).toBe(0);
          if (fault === "garbled") expect(launch.decision).toMatch(/^SyntaxError:/);
          else expect(launch.decision).toBe("Error: MXC working directory must lie inside a granted path");
        } finally {
          read.mockRestore();
          clock.mockRestore();
        }
      });
    });

    it.runIf(process.platform === "win32")("fails closed when the session is closed before a verify, with no pin outside it", async () => {
      const held = await launchPins(true, () => { warm.dead = true; });
      expect(held.release).toMatch(/ObligationRefusedError|session is closed/u);
      expect(held.pins.filter(pin => !pin.warm)).toEqual([]);
    });
  });

  it("refuses at activation a working directory the runtime root came to cover during the launch's waits", async () => {
    h.openRelay.mockImplementationOnce(async (_token: string, admission?: { adopt(close: () => Promise<void>): void }) => {
      admission?.adopt(h.closeRelay);
      h.privateRoots.mockReturnValue([WS]);
      return { port: 9, proxyAuthorization: "Basic eA==", registerPort: h.registerPort, recordRefusal: h.recordRefusal, close: h.closeRelay };
    });
    const lifecycle = createContainedShellLifecycle();
    try {
      const launch = await prepareMxcShellLaunch(INPUT, lifecycle);
      expect(() => launch.activate()).toThrow(/inside the sandbox runtime root/);
    } finally {
      h.privateRoots.mockReturnValue([]);
      await lifecycle.dispose();
    }
  });

  it.runIf(process.platform === "win32")("claims the watched project children at activation and quarantines only them after the shell job exits", async () => {
    relay();
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-shell-watch-")));
    const cwd = join(root, "project");
    const home = join(root, "home");
    mkdirSync(cwd);
    mkdirSync(home);
    vi.stubEnv("AVE_HOME", home);
    const carrier = join(cwd, ".ave");
    const agents = join(cwd, ".agents");
    const children = [join(carrier, "commands"), join(carrier, "hooks")];
    const denied = [agents, ...children];
    const lifecycle = createContainedShellLifecycle();
    const job = deferred<void>();
    try {
      const launch = await prepareMxcShellLaunch({ ...INPUT, cwd,
        filesystem: { ...INPUT.filesystem, allowWrite: [cwd], denyWrite: denied, requiredWriteDenies: denied },
        exists: (path) => existsSync(path) || path.endsWith("wxc-exec.exe"),
      }, lifecycle);
      expect(decodeRequest(launch.argv).filesystem.deniedPaths).toEqual([agents]);
      expect(existsSync(carrier)).toBe(false);
      // Nothing is claimed until the launcher is about to be spawned.
      expect(watchedProtectedRows().some((path) => children.includes(path))).toBe(false);
      launch.activate();
      expect(watchedProtectedRows()).toEqual(expect.arrayContaining(children));
      pruneWatchedRows([]);
      expect(watchedProtectedRows()).toEqual(expect.arrayContaining(children));
      lifecycle.jobStarted(job.promise);
      mkdirSync(carrier);
      for (const child of children) mkdirSync(child);
      const sibling = join(carrier, "ordinary.txt");
      writeFileSync(sibling, "keep");
      // A receipt no command result carried yet rides this command's result.
      deferWatchedReceipt("[fixture] receipt from a released holder");
      const disposal = lifecycle.dispose();
      expect(children.every(existsSync)).toBe(true);
      job.resolve(undefined);
      expect(await disposal).toEqual([]);
      expect(launch.watchedNotice).toContain(WATCHED_ROW_VIOLATION);
      expect(launch.watchedNotice).toContain("[fixture] receipt from a released holder");
      expect(children.some(existsSync)).toBe(false);
      expect(watchedProtectedRows().some((path) => children.includes(path))).toBe(false);
      expect(isWatchedWorkspaceConsumable(cwd)).toBe(true);
      expect(readFileSync(sibling, "utf8")).toBe("keep");
    } finally {
      job.resolve(undefined);
      await lifecycle.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("releases an activated claim when the launch ends without a shell job", async () => {
    relay();
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-shell-watch-")));
    const cwd = join(root, "project");
    const home = join(root, "home");
    mkdirSync(cwd);
    mkdirSync(home);
    vi.stubEnv("AVE_HOME", home);
    const children = [join(cwd, ".ave", "commands"), join(cwd, ".ave", "hooks")];
    const lifecycle = createContainedShellLifecycle();
    try {
      const launch = await prepareMxcShellLaunch({ ...INPUT, cwd,
        filesystem: { ...INPUT.filesystem, allowWrite: [cwd], denyWrite: children, requiredWriteDenies: children },
        exists: (path) => existsSync(path) || path.endsWith("wxc-exec.exe"),
      }, lifecycle);
      launch.activate();
      expect(watchedProtectedRows()).toEqual(expect.arrayContaining(children));
      expect(await lifecycle.dispose()).toEqual([]);
      expect(watchedProtectedRows().some((path) => children.includes(path))).toBe(false);
    } finally {
      await lifecycle.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("publishes no watched claim and sweeps nothing when the final cwd check fails", async () => {
    relay();
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-shell-check-")));
    const cwd = join(root, "project");
    const home = join(root, "home");
    mkdirSync(cwd);
    mkdirSync(home);
    vi.stubEnv("AVE_HOME", home);
    const watched = join(cwd, ".ave", "commands");
    const lifecycle = createContainedShellLifecycle();
    try {
      const launch = await prepareMxcShellLaunch({ ...INPUT, cwd,
        filesystem: { ...INPUT.filesystem, allowWrite: [cwd], denyWrite: [watched], requiredWriteDenies: [watched] },
        exists: (path) => existsSync(path) || path.endsWith("wxc-exec.exe"),
      }, lifecycle);
      const before = watchedProtectedRows();
      const failure = new Error("Final shell cwd check failed");
      let refused: unknown;
      try {
        launch.activate(() => { throw failure; });
      } catch (error) {
        refused = error;
      }
      const after = watchedProtectedRows();
      const active = h.openRelay.mock.calls[0]?.[1].acceptsConnections();
      mkdirSync(watched, { recursive: true });

      expect(await lifecycle.dispose()).toEqual([]);
      expect(existsSync(watched)).toBe(true);
      expect(launch.watchedNotice).toBeUndefined();
      expect(after).toEqual(before);
      expect(active).toBe(false);
      expect(refused).toBe(failure);
    } finally {
      await lifecycle.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("refuses at activation, naming the protected path, when a watched name's parent appeared after ranking, and sweeps nothing it never started", async () => {
    relay();
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-shell-late-")));
    const cwd = join(root, "project");
    const home = join(root, "home");
    mkdirSync(cwd);
    mkdirSync(home);
    vi.stubEnv("AVE_HOME", home);
    const children = [join(cwd, ".ave", "commands"), join(cwd, ".ave", "hooks")] as const;
    const lifecycle = createContainedShellLifecycle();
    try {
      const launch = await prepareMxcShellLaunch({ ...INPUT, cwd,
        filesystem: { ...INPUT.filesystem, allowWrite: [cwd], denyWrite: children, requiredWriteDenies: children },
        exists: (path) => existsSync(path) || path.endsWith("wxc-exec.exe"),
      }, lifecycle);
      mkdirSync(join(cwd, ".ave"));
      expect(() => launch.activate()).toThrow(t("sandboxPolicy.windowsProtectedWriteRefused", { path: children[0] }));
      expect(watchedProtectedRows().some((path) => children.includes(path))).toBe(false);
      // The host creates a name the refused launch ranked: a launch that never started moves nothing.
      mkdirSync(children[1]);
      expect(isWatchedWorkspaceConsumable(cwd)).toBe(true);
      expect(await lifecycle.dispose()).toEqual([]);
      expect(launch.watchedNotice).toBeUndefined();
      expect(existsSync(children[1])).toBe(true);
      expect(listWatchedQuarantine()).toEqual([]);
    } finally {
      await lifecycle.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32").each([
    { evidence: "unsupported", ubr: "UBR REG_DWORD 0x275a" },
    { evidence: "malformed", ubr: "UBR REG_SZ 0x280b" },
    { evidence: "inconclusive", ubr: undefined },
  ])("refuses launch before transport or spawn with $evidence Git servicing evidence", async ({ ubr }) => {
    // Each scenario represents a fresh host, before its first servicing query.
    vi.resetModules();
    const { hostSupportsVacantGitRows } = await vi.importActual<typeof import("../../permissions/mxc-git-discovery.js")>(
      "../../permissions/mxc-git-discovery.js",
    );
    const queried: string[] = [];
    h.readGitServicingValue = name => {
      queried.push(name);
      if (name === "DisplayVersion") return "DisplayVersion REG_SZ 26H2";
      if (name === "CurrentBuildNumber") return "CurrentBuildNumber REG_SZ 26300";
      if (ubr === undefined) throw new Error("Servicing value unavailable");
      return ubr;
    };
    const spawn = vi.spyOn(childProcess, "spawn").mockImplementation(() => { throw new Error("Unexpected process start"); });
    relay();
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-git-servicing-")));
    const cwd = join(root, "project");
    mkdirSync(cwd);
    const marker = join(cwd, ".git");
    const lifecycle = createContainedShellLifecycle();
    try {
      await h.gitServicingSupported.withImplementation(hostSupportsVacantGitRows, async () => {
        const result = prepareMxcShellLaunch({
          ...INPUT, cwd, filesystem: { ...INPUT.filesystem, allowWrite: [cwd], denyWrite: [marker] },
          gitDiscovery: { project: cwd, vacantWriteDenies: [marker] },
        }, lifecycle);
        await expect(result).rejects.toThrow(t("sandboxPolicy.windowsGitDiscoveryUnsupported"));
      });
      expect(queried).toEqual(["DisplayVersion", "CurrentBuildNumber", "UBR"]);
      expect(h.openRelay).not.toHaveBeenCalled();
      expect(openMxcRequestTransport).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      h.readGitServicingValue = undefined;
      await lifecycle.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const change of ["missing", "replaced"] as const) {
    it.runIf(process.platform === "win32")(`refuses activation with a ${change} Git marker parent`, async () => {
      relay();
      configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-git-parent-")));
      const cwd = join(root, "project");
      mkdirSync(cwd);
      const marker = join(cwd, ".git");
      const lifecycle = createContainedShellLifecycle();
      try {
        const launch = await prepareMxcShellLaunch({ ...INPUT, cwd,
          filesystem: { ...INPUT.filesystem, allowWrite: [cwd], denyWrite: [marker] },
          gitDiscovery: { project: cwd, vacantWriteDenies: [marker] },
        }, lifecycle);
        if (change === "missing") rmdirSync(cwd);
        else {
          renameSync(cwd, join(root, "old-project"));
          mkdirSync(cwd);
        }
        expect(() => launch.activate()).toThrow(t("sandboxPolicy.windowsGitDiscoveryParentRefused", { path: marker }));
        expect(watchedProtectedRows()).not.toContain(marker);
        expect(await lifecycle.dispose()).toEqual([]);
        expect(launch.watchedNotice).toBeUndefined();
      } finally {
        await lifecycle.dispose();
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  it.runIf(process.platform === "win32")("blocks host consumers when a watched Git marker appears", async () => {
    relay();
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-git-watch-")));
    const cwd = join(root, "project");
    const home = join(root, "home");
    mkdirSync(cwd);
    mkdirSync(home);
    vi.stubEnv("AVE_HOME", home);
    const marker = join(cwd, ".git");
    const lifecycle = createContainedShellLifecycle();
    try {
      const launch = await prepareMxcShellLaunch({ ...INPUT, cwd,
        filesystem: { ...INPUT.filesystem, allowWrite: [cwd], denyWrite: [marker] },
        gitDiscovery: { project: cwd, vacantWriteDenies: [marker] },
      }, lifecycle);
      expect(watchedProtectedRows()).not.toContain(marker);
      launch.activate();
      expect(watchedProtectedRows()).toContain(marker);
      lifecycle.jobStarted(Promise.resolve());
      // Model a host-side change after activation without granting this name to a child process.
      mkdirSync(marker);
      expect(isWatchedWorkspaceConsumable(cwd)).toBe(false);
      expect(await lifecycle.dispose()).toEqual([]);
      expect(launch.watchedNotice).toContain(WATCHED_ROW_VIOLATION);
      expect(existsSync(marker)).toBe(false);
    } finally {
      await lifecycle.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves what it allocated to its owner when the system root is missing", async () => {
    const roots = ["SystemRoot", "SYSTEMROOT", "windir", "WINDIR"];
    const previous = roots.map(key => process.env[key]);
    const lifecycle = createContainedShellLifecycle();
    try {
      for (const key of roots) vi.stubEnv(key, undefined);
      relay();
      const listen = vi.spyOn(net.Server.prototype, "listen");
      await expect(prepareMxcShellLaunch(INPUT, lifecycle)).rejects.toThrow(/system root/i);
      const server = listen.mock.contexts[0] as net.Server | undefined;
      expect(server?.listening).toBe(true);
      expect(h.closeRelay).not.toHaveBeenCalled();
      expect(await lifecycle.dispose()).toEqual([]);
      expect(server?.listening).toBe(false);
      expect(h.closeRelay).toHaveBeenCalledOnce();
    } finally {
      await lifecycle.dispose();
      vi.unstubAllEnvs();
      // Environment keys alias each other on Windows; restore defined values after all removals.
      roots.forEach((key, index) => { if (previous[index] !== undefined) process.env[key] = previous[index]; });
    }
  });

  it("holds the write roots' Git folders from before the policy is read until the job has ended", async () => {
    relay();
    const events: string[] = [];
    vi.mocked(holdGitFolders).mockImplementationOnce(roots => {
      events.push(`hold ${roots.join()}`);
      return () => { events.push("release"); };
    });
    h.assertHome.mockImplementation(() => { if (events.at(-1) !== "policy") events.push("policy"); });
    const lifecycle = createContainedShellLifecycle();
    await prepareMxcShellLaunch(INPUT, lifecycle);
    expect(events).toEqual([`hold ${WS}`, "policy"]);
    let end!: () => void;
    lifecycle.jobStarted(new Promise<void>(resolve => { end = resolve; }));
    lifecycle.revoke();
    const disposed = lifecycle.dispose();
    await new Promise(resolve => { setTimeout(resolve, 20); });
    expect(events).not.toContain("release");
    end();
    expect(await disposed).toEqual([]);
    expect(events.at(-1)).toBe("release");
    h.assertHome.mockReset();
  });

  it("refuses the launch when a Git folder cannot be held", async () => {
    relay();
    vi.mocked(holdGitFolders).mockImplementationOnce(() => { throw new Error("not held"); });
    const lifecycle = createContainedShellLifecycle();
    await expect(prepareMxcShellLaunch(INPUT, lifecycle)).rejects.toThrow("not held");
    expect(await lifecycle.dispose()).toEqual([]);
  });

  it.each([
    { launch: "a parser whose start without a proxy is proven", proven: true, parser: true, proxy: false },
    { launch: "a parser whose start without a proxy is not proven", proven: false, parser: true, proxy: true },
    { launch: "a command", proven: true, parser: false, proxy: true },
  ])("gives $launch a proxy entry: $proxy", async ({ proven, parser, proxy }) => {
    relay();
    vi.mocked(parserStartsWithoutProxy).mockReturnValue(proven);
    const openListener = vi.spyOn(invocationProxy, "openInvocationProxyListener");
    const lifecycle = createContainedShellLifecycle();
    try {
      const launch = await prepareMxcShellLaunch({ ...INPUT, ...(parser ? { rowScope: [WS] } : {}) }, lifecycle);
      const request = decodeRequest(launch.argv);
      expect(request.runtimeConfig).toEqual(proxy ? { networkProxy: `http://127.0.0.1:${launch.proxyPort}` } : undefined);
      expect(request.network.ingress).toEqual(proxy ? { default: "allow", hostLoopback: "allow" } : { default: "deny", hostLoopback: "deny" });
      expect(launch.proxyPort > 0).toBe(proxy);
      expect(openListener).toHaveBeenCalledTimes(proxy ? 1 : 0);
      expect(h.openRelay).toHaveBeenCalledTimes(proxy ? 1 : 0);
      if (parser) expect(parserStartsWithoutProxy).toHaveBeenCalledWith("verified-launcher");
      expect(launch.activate()).toBeDefined();
    } finally {
      vi.mocked(parserStartsWithoutProxy).mockReturnValue(false);
      openListener.mockRestore();
      expect(await lifecycle.dispose()).toEqual([]);
    }
  });

  it("opens the invocation's own listener and points the container's only network path at it", async () => {
    relay();
    const lifecycle = createContainedShellLifecycle();
    const launch = await prepareMxcShellLaunch(INPUT, lifecycle);
    try {
      expect(h.openRelay).toHaveBeenCalledWith("tok", expect.objectContaining({ signal: lifecycle.signal }));
      const admission = h.openRelay.mock.calls[0]?.[1];
      expect(admission.acceptsConnections()).toBe(false);
      launch.activate();
      expect(admission.acceptsConnections()).toBe(true);
      expect(launch.argv[0]).toBe(String.raw`C:\Ave\resources\mxc\x64\wxc-exec.exe`);
      const request = decodeRequest(launch.argv);
      expect(request["runtimeConfig"]).toEqual({ networkProxy: `http://127.0.0.1:${launch.proxyPort}` });
      expect(request["network"]["egress"]).toEqual({ default: "deny" });
      expect(request["filesystem"]["readwritePaths"]).toEqual([WS]);
      // The MXC timeout trails the host's own lifetime watch.
      expect(request["process"]["timeout"]).toBe(35_000);
      expect(await probePort(launch.proxyPort)).toBe("served");
      expect(h.registerPort).toHaveBeenCalledWith(launch.proxyPort);
    } finally {
      expect(await lifecycle.dispose()).toEqual([]);
    }
    expect(await probePort(launch.proxyPort)).toBe("refused");
    expect(h.closeRelay).toHaveBeenCalledOnce();
  });

  it("serializes the same network policy and each invocation's own proxy listener URL", async () => {
    const networkBytes = (encoded: string | undefined): Buffer => {
      const json = Buffer.from(encoded ?? "", "base64").toString("utf8");
      const network = /,"network":(.+?),"runtimeConfig":/.exec(json)?.[1];
      if (network === undefined) throw new Error("Missing network section");
      return Buffer.from(network, "utf8");
    };
    relay();
    const openListener = vi.spyOn(invocationProxy, "openInvocationProxyListener");
    const lifecycle = createContainedShellLifecycle();
    try {
      const { argv } = await prepareMxcShellLaunch(INPUT, lifecycle);
      let probeNetwork: Buffer | undefined;
      let probeProxy: string | undefined;
      await expect(probeMxcPowerShellStart({
        platform: "win32", arch: "x64", resourcePath: "C:/example/resources", windowsBuild: null,
        probeDirectory: "C:/example/scratch", systemRoot: "C:/Windows", exists: () => true, sha256: async () => "",
        run: async (file, args) => {
          if (args[0] === "--config-base64") {
            probeNetwork = networkBytes(args[1]);
            probeProxy = decodeRequest([file, ...args]).runtimeConfig.networkProxy;
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      }, openListener)).resolves.toMatchObject({ state: "available" });
      expect(openListener).toHaveBeenCalledTimes(2);
      const shellListener = await openListener.mock.results[0]?.value;
      const probeListener = await openListener.mock.results[1]?.value;
      if (shellListener === undefined || probeListener === undefined) throw new Error("Missing invocation listener");
      expect(decodeRequest(argv).runtimeConfig.networkProxy).toBe(shellListener.url);
      expect(probeProxy).toBe(probeListener.url);
      expect(probeListener.url).not.toBe(shellListener.url);
      expect(probeNetwork).toEqual(networkBytes(argv[2]));
    } finally {
      await lifecycle.dispose();
    }
  });

  it("grants nothing inside the Ave home outside its re-allowed children", async () => {
    relay();
    const home = String.raw`C:\Users\alice\.ave`;
    const workspace = String.raw`C:\Users\alice\.ave\workspace\repo`;
    h.boundary.mockImplementation((path: string) => path.startsWith(`${home}\\`) && !path.startsWith(`${home}\\workspace\\`) ? home : undefined);
    for (const path of [workspace, `${home}\\logs`, `${home}\\traces`]) onDrive(path);
    const lifecycle = createContainedShellLifecycle();
    try {
      const launch = await prepareMxcShellLaunch({ ...INPUT, cwd: workspace, filesystem: {
        // The home boundary is a read boundary, as the shell composes it; a re-allowed child carves it.
        allowWrite: [workspace, `${home}\\logs`], allowRead: [`${home}\\traces`, workspace], denyRead: [`${home}\\`], denyWrite: [],
      } }, lifecycle);
      const request = decodeRequest(launch.argv);
      expect(request.filesystem.readwritePaths).toEqual([workspace]);
      expect(JSON.stringify(request.filesystem)).not.toMatch(/logs|traces/);
    } finally {
      expect(await lifecycle.dispose()).toEqual([]);
    }
  });

  it("states the user's read denies as their own rows: one inside a grant is denied, one over the workspace refuses the launch", async () => {
    relay();
    const secret = winPath.join(WS, "secret");
    onDrive(secret);
    try {
      h.userDenies.mockReturnValue([secret]);
      const lifecycle = createContainedShellLifecycle();
      try {
        const request = decodeRequest((await prepareMxcShellLaunch(INPUT, lifecycle)).argv);
        expect(request.filesystem.readwritePaths).toEqual([WS]);
        expect(request.filesystem.deniedPaths).toEqual([secret]);
      } finally {
        expect(await lifecycle.dispose()).toEqual([]);
      }
      h.userDenies.mockReturnValue([WS]);
      const refused = createContainedShellLifecycle();
      try {
        await expect(prepareMxcShellLaunch(INPUT, refused)).rejects.toThrow(/working directory must lie inside a granted path/);
      } finally {
        await refused.dispose();
      }
    } finally {
      h.userDenies.mockReturnValue([]);
    }
  });

  describe.runIf(process.platform === "win32")("the confinement backends' own state", () => {
    // These paths use the host filesystem, so their lookup needs the host's resources.
    beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
    const runtimeRoot = (): string => String(mxcConfinementStatePaths()[0]);

    it.each([
      ["the runtime root", () => runtimeRoot(), "container-runtime"],
      ["a child of the runtime root", () => winPath.join(runtimeRoot(), "runs", "other"), "container-runtime"],
      ["an ancestor of the runtime root", () => winPath.dirname(winPath.dirname(runtimeRoot())), undefined],
    ])("refuses a write root at %s before ranking or any listener", async (_name, path, reason) => {
      relay();
      const lifecycle = createContainedShellLifecycle();
      try {
        const allowWrite = [WS, path()];
        await expect(prepareMxcShellLaunch({ ...INPUT, filesystem: { ...INPUT.filesystem, allowWrite } }, lifecycle))
          .rejects.toMatchObject({ code: "confinement-state-write-grant", path: allowWrite[1], ...reason === undefined ? {} : { reason } });
        expect(h.openRelay).not.toHaveBeenCalled();
      } finally {
        expect(await lifecycle.dispose()).toEqual([]);
      }
    });

    it("checks the write roots again at activation, so a folder swapped into a backend's state after the first check is refused", async () => {
      const fixture = mkdtempSync(winPath.join(tmpdir(), "shell-state-swap-"));
      const state = winPath.join(runtimeRoot(), "runs", "swap-target");
      const swapped = winPath.join(fixture, "out");
      mkdirSync(swapped);
      mkdirSync(state, { recursive: true });
      relay();
      const open = h.openRelay.getMockImplementation();
      h.openRelay.mockImplementationOnce(async (...args: unknown[]) => {
        rmdirSync(swapped);
        symlinkSync(state, swapped, "junction");
        return open?.(...args);
      });
      const lifecycle = createContainedShellLifecycle();
      try {
        const launch = await prepareMxcShellLaunch({ ...INPUT, filesystem: { ...INPUT.filesystem, allowWrite: [WS, swapped] } }, lifecycle);
        expect(thrownBy(() => launch.activate())).toMatchObject({ code: "confinement-state-write-grant", path: swapped, reason: "container-runtime" });
      } finally {
        expect(await lifecycle.dispose()).toEqual([]);
        rmdirSync(swapped);
        rmSync(fixture, { recursive: true, force: true });
      }
    });

    it("keeps a read of the runtime root on the read policy", async () => {
      relay();
      const lifecycle = createContainedShellLifecycle();
      try {
        const launch = await prepareMxcShellLaunch({ ...INPUT, filesystem: { ...INPUT.filesystem, allowRead: [runtimeRoot()] } }, lifecycle);
        expect(decodeRequest(launch.argv).filesystem.readwritePaths).toEqual([WS]);
      } finally {
        expect(await lifecycle.dispose()).toEqual([]);
      }
    });

    describe("this invocation's own issued HOME under the runtime root", () => {
      let base = "";
      let own = "";
      beforeEach(() => {
        base = realpathSync.native(mkdtempSync(winPath.join(tmpdir(), "shell-own-home-")));
        vi.stubEnv("AVE_TEST_SANDBOX_BASE", base);
        own = winPath.join(runtimeRoot(), "homes", "ave-sandbox-home-own");
        mkdirSync(winPath.join(own, "AppData"), { recursive: true });
        recordIssuedContainerHome(own, runtimeRoot());
        h.liveHomes.add(own);
        relay();
      });
      afterEach(() => {
        h.liveHomes.delete(own);
        forgetIssuedContainerHome(own);
        sandboxCapability.__resetSandboxHomesUnavailableForTest();
        rmSync(base, { recursive: true, force: true });
      });
      const launch = async (allowWrite: string[]) => {
        const lifecycle = createContainedShellLifecycle();
        try {
          const prepared = await prepareMxcShellLaunch({ ...INPUT, sandboxHome: own, filesystem: { ...INPUT.filesystem, allowWrite } }, lifecycle);
          prepared.activate();
          return decodeRequest(prepared.argv).filesystem.readwritePaths;
        } finally {
          expect(await lifecycle.dispose()).toEqual([]);
        }
      };
      // Runs `change` while the launch waits for its relay, after the first state check; activation observes it.
      const duringPreparation = (change: () => void): void => {
        const open = h.openRelay.getMockImplementation();
        h.openRelay.mockImplementationOnce(async (...args: unknown[]) => { change(); return open?.(...args); });
      };

      describe("with one private folder of Ave to read", () => {
        let home = "";
        let folder = "";
        beforeEach(() => {
          home = winPath.join(runtimeRoot(), "homes", "ave-sandbox-home-private");
          folder = winPath.join(home, "bundle-1");
          mkdirSync(folder, { recursive: true });
          mkdirSync(winPath.join(home, "other"));
          recordIssuedContainerHome(home, runtimeRoot());
          h.liveHomes.add(home);
          for (const live of [home, own]) liveSandboxProcessHomes.add(live);
        });
        afterEach(() => {
          h.liveHomes.delete(home);
          for (const live of [home, own]) liveSandboxProcessHomes.delete(live);
          forgetIssuedContainerHome(home);
        });
        const reading = async (input: Partial<PrepareMxcShellLaunchInput> = {}) => {
          const lifecycle = createContainedShellLifecycle();
          try {
            const prepared = await prepareMxcShellLaunch({ ...INPUT, sandboxHome: own, privateRead: issuePrivateRead(home, folder),
              filesystem: { ...INPUT.filesystem, allowWrite: [WS, own] }, ...input }, lifecycle);
            prepared.activate();
            return decodeRequest(prepared.argv).filesystem;
          } finally {
            expect(await lifecycle.dispose()).toEqual([]);
          }
        };

        it("grants that folder to read, and nothing else of its HOME", async () => {
          const filesystem = await reading();
          expect(filesystem.readwritePaths).toEqual([WS, own]);
          expect(filesystem.readonlyPaths).toContain(folder);
          expect((filesystem.readonlyPaths ?? []).filter((path: string) => path.startsWith(home))).toEqual([folder]);
        });

        it("refuses a second command", async () => {
          const privateRead = issuePrivateRead(home, folder);
          await reading({ privateRead });
          await expect(reading({ privateRead })).rejects.toThrow("not issued for this command");
        });

        it("refuses a folder in the command's own HOME, which it may write", async () => {
          await expect(reading({ privateRead: issuePrivateRead(own, winPath.join(own, "AppData")) })).rejects.toThrow("Private folder cannot be granted");
        });

        it("refuses a folder the person's own rule keeps closed", async () => {
          h.userDenies.mockReturnValue([home]);
          try { await expect(reading()).rejects.toThrow("Private folder cannot be granted"); } finally { h.userDenies.mockReturnValue([]); }
        });

        it("refuses a parser launch", async () => {
          await expect(reading({ rowScope: [WS, own] })).rejects.toThrow("Private folder cannot be granted");
        });

        it.each([
          ["its HOME is no longer live", () => { h.liveHomes.delete(home); }],
          ["its HOME is released", () => { forgetIssuedContainerHome(home); }],
          ["another folder takes its place", () => { renameSync(folder, `${folder}.old`); mkdirSync(folder); }],
        ])("refuses the launch when %s while it prepares", async (_case, change) => {
          duringPreparation(change);
          await expect(reading()).rejects.toThrow(/Private folder|no longer the one issued/u);
        });
      });

      it("passes it and refuses another HOME there", async () => {
        const sibling = winPath.join(runtimeRoot(), "homes", "ave-sandbox-home-sibling");
        expect(await launch([WS, own, winPath.join(own, "AppData")])).toEqual([WS, own, winPath.join(own, "AppData")]);
        await expect(launch([WS, own, sibling])).rejects.toMatchObject({ code: "confinement-state-write-grant", path: sibling, reason: "container-runtime" });
        forgetIssuedContainerHome(own);
        await expect(launch([WS, own])).rejects.toMatchObject({ code: "confinement-state-write-grant", path: own, reason: "container-runtime" });
      });

      it.each([
        ["forgotten", () => forgetIssuedContainerHome(own)],
        ["issued again at the same name", () => { forgetIssuedContainerHome(own); recordIssuedContainerHome(own, runtimeRoot()); }],
      ])("refuses the launch once it is %s while the launch prepares, granted or not", async (_case, change) => {
        for (const allowWrite of [[WS, own], [WS]]) {
          duringPreparation(change);
          await expect(launch(allowWrite)).rejects.toThrow(/Container HOME is no longer the one issued to this launch/u);
          forgetIssuedContainerHome(own);
          recordIssuedContainerHome(own, runtimeRoot());
        }
        expect(h.openRelay).toHaveBeenCalledTimes(2);
      });

      it("refuses with the named reason once it is replaced while the launch prepares", async () => {
        duringPreparation(() => { renameSync(own, `${own}.old`); mkdirSync(own); });
        await expect(launch([WS, own])).rejects.toMatchObject({ code: "sandbox-home-unavailable" });
      });
    });
  });

  describe("the container runtime root", () => {
    const ROOT = String.raw`C:\Users\alice\AppData\Local\ai.agent-connector.ave\mxc-runtime`;
    const HOMES = `${ROOT}\\homes`;
    const OWN = `${HOMES}\\ave-sandbox-home-own`;
    const SIBLING = `${HOMES}\\ave-sandbox-home-sibling`;
    const STAGING = `${ROOT}\\staging`;
    const CLOSED = [ROOT, HOMES, SIBLING, `${SIBLING}\\AppData`, `${SIBLING}.owner`, STAGING, `${STAGING}\\0123456789abcdef0123456789abcdef`];
    beforeEach(() => {
      relay();
      h.privateRoots.mockReturnValue([`${ROOT}\\`]);
      h.liveHomes.add(OWN);
      // Admission ranks only what is on the drive.
      for (const path of [OWN, `${OWN}\\AppData`, `${ROOT}-other\\repo`, ...CLOSED]) onDrive(path);
    });
    afterEach(() => {
      h.privateRoots.mockReturnValue([]);
      h.liveHomes.clear();
    });
    const launchWith = async (input: Partial<PrepareMxcShellLaunchInput>) => {
      const lifecycle = createContainedShellLifecycle();
      try {
        return decodeRequest((await prepareMxcShellLaunch({ ...INPUT, ...input }, lifecycle)).argv).filesystem;
      } finally {
        expect(await lifecycle.dispose()).toEqual([]);
      }
    };

    it("grants only this invocation's own HOME there, for writes and reads alike", async () => {
      const filesystem = await launchWith({ sandboxHome: OWN, filesystem: {
        allowWrite: [WS, ...CLOSED, OWN], allowRead: [...CLOSED, `${OWN}\\AppData`], denyRead: [], denyWrite: [],
      } });
      expect(filesystem.readwritePaths).toEqual([WS, OWN]);
      expect(filesystem.readonlyPaths ?? []).toEqual([`${OWN}\\AppData`]);
      expect(JSON.stringify(filesystem)).not.toMatch(/sibling|staging|homes"|mxc-runtime"/u);
    });

    it("keeps the root denied beneath a granted ancestor, whatever is asked for inside it", async () => {
      const profile = String.raw`C:\Users\alice`;
      const filesystem = await launchWith({ cwd: profile, filesystem: {
        allowWrite: [profile, ...CLOSED], allowRead: CLOSED, denyRead: [], denyWrite: [],
      } });
      expect(filesystem.readwritePaths).toEqual([profile]);
      expect(filesystem.deniedPaths).toEqual([ROOT]);
    });

    it("grants no HOME the host does not hold, and none without a HOME of its own", async () => {
      for (const sandboxHome of [SIBLING, HOMES, ROOT, undefined]) {
        const filesystem = await launchWith({ ...(sandboxHome === undefined ? {} : { sandboxHome }), filesystem: {
          allowWrite: [WS, SIBLING, OWN], allowRead: [SIBLING, OWN], denyRead: [], denyWrite: [],
        } });
        expect(filesystem.readwritePaths, String(sandboxHome)).toEqual([WS]);
      }
    });

    it("refuses the launch before anything is allocated while the root is not proved", async () => {
      h.startRoot.mockImplementationOnce(() => { throw new Error("Container runtime root was not established when the sandbox started"); });
      const lifecycle = createContainedShellLifecycle();
      try {
        await expect(prepareMxcShellLaunch({ ...INPUT, sandboxHome: OWN }, lifecycle)).rejects.toThrow(/not established/u);
        expect(h.wxcExec).not.toHaveBeenCalled();
        expect(h.openRelay).not.toHaveBeenCalled();
      } finally {
        expect(await lifecycle.dispose()).toEqual([]);
      }
    });

    it("admits a working directory beside it", async () => {
      const sibling = `${ROOT}-other\\repo`;
      const filesystem = await launchWith({ cwd: sibling, sandboxHome: OWN, filesystem: { allowWrite: [sibling, OWN], allowRead: [], denyRead: [], denyWrite: [] } });
      expect(filesystem.readwritePaths).toEqual([sibling, OWN]);
    });

    it("admits its own issued HOME itself, asking with this invocation's HOME", async () => {
      const filesystem = await launchWith({ cwd: OWN, sandboxHome: OWN, filesystem: { allowWrite: [OWN], allowRead: [], denyRead: [], denyWrite: [] } });
      expect(filesystem.readwritePaths).toEqual([OWN]);
      expect(h.issuedHome).toHaveBeenCalledWith(OWN, OWN);
    });

    it("refuses its own HOME by name once it is no longer the directory issued", async () => {
      h.issuedHome.mockReturnValueOnce(false);
      await expect(launchWith({ cwd: OWN, sandboxHome: OWN, filesystem: { allowWrite: [OWN], allowRead: [], denyRead: [], denyWrite: [] } }))
        .rejects.toThrow(/working directory is inside the sandbox runtime root/u);
    });

    it.each([...CLOSED, `${OWN}\\work`])("refuses a working directory inside it: %s", async (cwd) => {
      const lifecycle = createContainedShellLifecycle();
      try {
        await expect(prepareMxcShellLaunch({ ...INPUT, cwd, sandboxHome: OWN,
          filesystem: { allowWrite: [cwd, OWN], allowRead: [], denyRead: [], denyWrite: [] } }, lifecycle))
          .rejects.toThrow(/working directory is inside the sandbox runtime root/u);
        expect(h.openRelay).not.toHaveBeenCalled();
      } finally {
        expect(await lifecycle.dispose()).toEqual([]);
      }
    });
  });

  it.runIf(process.platform === "win32")("protects admitted names in a scoped payload despite narrower grants", async () => {
    relay();
    const sibling = String.raw`C:\work\extra`;
    const names = [".env", "nested\\.ENV.LOCAL", "nested\\id_ed25519", "public.pem", "public.key",
      "nested\\.git-credentials", "nested\\.ssh\\note.txt", ".git\\config",
      ".vscode\\settings.json", ".ave\\hooks\\guard.ps1"];
    for (const name of [...names, ".env.example"]) onDrive(`${WS}\\${name}`, "file");
    onDrive(`${sibling}\\.env`, "file");
    for (const name of ["head", "Config", "config.worktree"]) onDrive(`${sibling}\\store\\${name}`, "file");
    for (const name of ["objects", "refs"]) onDrive(`${sibling}\\store\\${name}`);
    onDrive(`${sibling}\\config`, "file");
    const lifecycle = createContainedShellLifecycle();
    try {
      const scoped = { ...INPUT, protectedReadScan: { deadline: Number.POSITIVE_INFINITY },
        filesystem: { ...INPUT.filesystem, allowRead: [sibling, `${WS}\\.git\\config`] } };
      const launch = await prepareMxcShellLaunch(scoped, lifecycle);
      const rows = decodeRequest(launch.argv).filesystem;
      const covers = (path: string): boolean => (rows.deniedPaths as string[]).some(denied => path === denied || path.startsWith(`${denied}\\`));
      for (const name of names) expect(covers(`${WS}\\${name}`)).toBe(true);
      expect(covers(`${sibling}\\.env`)).toBe(true);
      expect(covers(`${sibling}\\store\\Config`)).toBe(true);
      expect(covers(`${sibling}\\store\\config.worktree`)).toBe(true);
      expect(covers(`${sibling}\\config`)).toBe(false);
      expect(covers(`${WS}\\.env.example`)).toBe(false);
      expect(rows.readonlyPaths ?? []).not.toContain(`${WS}\\.git\\config`);
    } finally {
      expect(await lifecycle.dispose()).toEqual([]);
    }
  });

  it("refuses a scoped payload if a listed entry cannot be verified", async () => {
    relay();
    onDrive(`${WS}\\vanished`, "vanished");
    const lifecycle = createContainedShellLifecycle();
    try {
      const scoped = { ...INPUT, protectedReadScan: { deadline: Number.POSITIVE_INFINITY } };
      await expect(prepareMxcShellLaunch(scoped, lifecycle)).rejects.toThrow(/protected read coverage/i);
      expect(h.openRelay).not.toHaveBeenCalled();
    } finally {
      expect(await lifecycle.dispose()).toEqual([]);
    }
  });

  it("checks scoped read coverage again at activation", async () => {
    relay();
    onDrive(`${WS}\\.env`, "file");
    const lifecycle = createContainedShellLifecycle();
    try {
      const scoped = { ...INPUT, protectedReadScan: { deadline: Number.POSITIVE_INFINITY } };
      const launch = await prepareMxcShellLaunch(scoped, lifecycle);
      onDrive(`${WS}\\.env.local`, "file");
      expect(() => launch.activate()).toThrow(/changed/i);
    } finally {
      expect(await lifecycle.dispose()).toEqual([]);
    }
  });

  it("expands a pattern deny over the filesystem by default, denies a placeholder directory whole and leaves links alone", async () => {
    relay();
    const sessions = String.raw`C:\Users\bob\.ave\sessions`;
    // Listing reports every reparse point as a link; lstat separates a real link from a cloud placeholder directory.
    onDrive(`${sessions}\\one\\.ssh`);
    onDrive(String.raw`C:\Users\bob\elsewhere\.ssh`);
    onDrive(`${sessions}\\link`, "link", String.raw`C:\Users\bob\elsewhere`);
    onDrive(`${sessions}\\cloud`, "placeholder");
    onDrive(`${sessions}\\gone`, "vanished");
    const lifecycle = createContainedShellLifecycle();
    try {
      // A pattern row is expanded over the filesystem whatever its floor.
      const pattern = `${sessions}/**/.ssh`;
      const launch = await prepareMxcShellLaunch({ ...INPUT, filesystem: { ...INPUT.filesystem, allowRead: [sessions],
        denyRead: [pattern] } }, lifecycle);
      expect(h.listed).toContain(sessions);
      for (const name of ["link", "cloud", "gone"]) expect(h.listed).not.toContain(`${sessions}\\${name}`);
      expect(decodeRequest(launch.argv)["filesystem"]["deniedPaths"]).toEqual([`${sessions}\\cloud`, `${sessions}\\one\\.ssh`]);
    } finally {
      expect(await lifecycle.dispose()).toEqual([]);
    }
  });

  it("skips entries removed since the listing, so they count toward no walk cap", async () => {
    relay();
    const sessions = String.raw`C:\Users\bob\.ave\sessions`;
    onDrive(`${sessions}\\one\\.ssh`);
    // One more than the walk cap; a listing still reports each, as a link.
    for (let index = 0; index <= 20_000; index++) onDrive(`${sessions}\\gone-${index}`, "vanished");
    const lifecycle = createContainedShellLifecycle();
    try {
      const pattern = `${sessions}/**/.ssh`;
      const launch = await prepareMxcShellLaunch({ ...INPUT, filesystem: { ...INPUT.filesystem, allowRead: [sessions],
        denyRead: [pattern] } }, lifecycle);
      expect(decodeRequest(launch.argv).filesystem.deniedPaths).toEqual([`${sessions}\\one\\.ssh`]);
    } finally {
      expect(await lifecycle.dispose()).toEqual([]);
    }
  });

  it("refuses without the sandbox proxy, since the container would have no network path", async () => {
    h.openRelay.mockRejectedValueOnce(new Error("the sandbox proxy is not running"));
    const lifecycle = createContainedShellLifecycle();
    await expect(prepareMxcShellLaunch(INPUT, lifecycle)).rejects.toThrow(/sandbox proxy is not running/);
    expect(await lifecycle.dispose()).toEqual([]);
  });

  it("refuses when the launcher is missing from the installation", async () => {
    relay();
    const lifecycle = createContainedShellLifecycle();
    // Fixed words: the launcher's absolute path is not part of the failure.
    await expect(prepareMxcShellLaunch({ ...INPUT, exists: (p) => !p.endsWith("wxc-exec.exe") }, lifecycle))
      .rejects.toThrow(/^Contained shell launcher is missing from this installation$/u);
    expect(reportWindowsBackendLoss).toHaveBeenCalledExactlyOnceWith(vi.mocked(observeWindowsBackend).mock.results[0]?.value);
    expect(await lifecycle.dispose()).toEqual([]);
    expect(h.openRelay).not.toHaveBeenCalled();
  });

  it("refuses an ambiguous hash read without reporting shared backend loss", async () => {
    relay();
    h.wxcExec.mockRejectedValueOnce(Object.assign(new Error(String.raw`could not read D:\example\outside\wxc-exec.exe`), { code: "EACCES" }));
    const lifecycle = createContainedShellLifecycle();
    const error: unknown = await prepareMxcShellLaunch(INPUT, lifecycle).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Contained shell launcher could not be verified on this installation");
    expect((error as Error).cause).toBeUndefined();
    expect(reportWindowsBackendLoss).not.toHaveBeenCalled();
    expect(await lifecycle.dispose()).toEqual([]);
    expect(h.openRelay).not.toHaveBeenCalled();
  });

  it.each([
    ["the request cannot be built", { cwd: String.raw`D:\elsewhere` }, /./],
    ["the policy exceeds the delivery cap", { commandLine: "x".repeat(MXC_REQUEST_CHARACTER_LIMIT) }, /^Windows sandbox policy is too large:/],
  ] as const)("hands every endpoint it bound to its owner when %s", async (_case, change, failure) => {
    relay();
    const listen = vi.spyOn(net.Server.prototype, "listen");
    const lifecycle = createContainedShellLifecycle();
    await expect(prepareMxcShellLaunch({ ...INPUT, ...change }, lifecycle)).rejects.toThrow(failure);
    const server = listen.mock.contexts[0] as net.Server | undefined;
    expect(server?.listening).toBe(true);
    expect(await lifecycle.dispose()).toEqual([]);
    expect(server?.listening).toBe(false);
    expect(h.closeRelay).toHaveBeenCalledOnce();
  });

  it.each([["win32", 1], ["darwin", 2], ["linux", 2]] as const)("closes pending listeners when the invocation ends on %s", async (platform, bindCount) => {
    relay();
    vi.spyOn(osSandbox, "getWindowsProxyPortRange").mockReturnValue([1, 1]);
    const lifecycle = createContainedShellLifecycle();
    const hostPlatform = process.platform;
    // Only the listener's bind behavior varies in this test.
    const openListener = invocationProxy.openInvocationProxyListener;
    vi.spyOn(invocationProxy, "openInvocationProxyListener").mockImplementationOnce(async options => {
      setProcessPlatform(platform);
      try { return await openListener(options); }
      finally { setProcessPlatform(hostPlatform); }
    });
    const listen = net.Server.prototype.listen;
    const bind = deferred<void>();
    const binding = deferred<void>();
    const servers: net.Server[] = [];
    vi.spyOn(net.Server.prototype, "listen").mockImplementation(function (this: net.Server, ...args: unknown[]) {
      servers.push(this);
      binding.resolve();
      void bind.promise.then(() => listen.apply(this, args as Parameters<typeof listen>));
      return this;
    });
    const prepared = prepareMxcShellLaunch(INPUT, lifecycle).then(() => "prepared", (error: unknown) => error);
    try {
      const firstBindOrExit = await Promise.race([binding.promise, prepared]);
      if (firstBindOrExit instanceof Error) throw firstBindOrExit;
      expect(servers).toHaveLength(1);
      lifecycle.revoke();
      bind.resolve();
      expect(await prepared).toBeInstanceOf(Error);
      expect(servers).toHaveLength(bindCount);
      expect(h.registerPort).not.toHaveBeenCalled();
      expect(await lifecycle.dispose()).toEqual([]);
      expect(servers.every((server) => !server.listening)).toBe(true);
      expect(h.closeRelay).toHaveBeenCalledOnce();
    } finally {
      bind.resolve();
      await lifecycle.dispose();
    }
  });

  it("withdraws policy delivery immediately when a running invocation is revoked", async () => {
    const lifecycle = createContainedShellLifecycle();
    const exited = deferred<void>();
    let delivery: { signal?: AbortSignal; assertStillValid?: () => void } | undefined;
    const release = vi.fn(async () => {});
    vi.spyOn(policyPipe, "openMxcPolicyPipe").mockImplementation(async (...args) => {
      delivery = (args as unknown[])[2] as typeof delivery;
      return { bindChild: () => {}, release };
    });
    relay();
    try {
      const launch = await prepareMxcShellLaunch({ ...INPUT, commandLine: "x".repeat(25_000) }, lifecycle);
      launch.activate();
      lifecycle.jobStarted(exited.promise);
      lifecycle.revoke();
      expect(delivery?.signal?.aborted).toBe(true);
      expect(() => delivery?.assertStillValid?.()).toThrow();
      expect(release).not.toHaveBeenCalled();
    } finally { exited.resolve(); await lifecycle.dispose(); }
  });

  it.skipIf(process.platform !== "win32")("creates no policy release marker or helper after listener setup loses the runtime root proof", async () => {
    const root = mkdtempSync(join(tmpdir(), "shell-policy-root-"));
    const lifecycle = createContainedShellLifecycle();
    const refusal = new Error("Runtime root proof lost");
    const marker = vi.spyOn(releaseGate, "createMxcStartAuthorization");
    vi.spyOn(helperPath, "withWindowsPathKindHelper").mockImplementation(launch => launch("ave-path-kind.exe"));
    const spawn = vi.spyOn(childProcess, "spawn").mockImplementation(() => { throw new Error("Unexpected policy helper start"); });
    let proved = true;
    relay();
    const open = h.openRelay.getMockImplementation();
    if (open === undefined) throw new Error("Missing relay fixture");
    h.openRelay.mockImplementation(async (...args) => {
      const listener = await open(...args);
      proved = false;
      return listener;
    });
    try {
      await h.startRoot.withImplementation(() => {
        if (!proved) throw refusal;
        return root;
      }, async () => {
        const result = await prepareMxcShellLaunch({ ...INPUT, commandLine: "x".repeat(25_000) }, lifecycle)
          .catch((error: unknown) => error);
        expect(marker).not.toHaveBeenCalled();
        expect(spawn).not.toHaveBeenCalled();
        expect(readdirSync(root)).toEqual([]);
        expect(result).toMatchObject({ cause: refusal });
      });
    } finally {
      await lifecycle.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("observes the seal three times for a piped launch: preparation and each policy write", async () => {
    const lifecycle = createContainedShellLifecycle();
    const exited = deferred<void>();
    let delivery: { assertStillValid: () => void; assertBeforeRelease?: () => void } | undefined;
    const pipe = vi.spyOn(policyPipe, "openMxcPolicyPipe").mockImplementation(async (...args) => {
      delivery = (args as unknown[])[2] as typeof delivery;
      // Release gate and helper spawn.
      delivery?.assertStillValid();
      delivery?.assertStillValid();
      return { bindChild: () => {}, release: async () => {} };
    });
    let observations = 0;
    h.observe = (check) => { if (check === "home") observations += 1; };
    relay();
    try {
      const launch = await prepareMxcShellLaunch({ ...INPUT, commandLine: "x".repeat(25_000) }, lifecycle);
      expect(pipe).toHaveBeenCalledOnce();
      expect(observations).toBe(1);
      launch.activate();
      lifecycle.jobStarted(exited.promise);
      expect(observations).toBe(1);
      if (delivery === undefined) throw new Error("missing policy admission");
      // Reader bind, then authorize and write for each of the two deliveries, then the helper's end of stream.
      delivery.assertStillValid();
      for (let write = 0; write < 2; write += 1) {
        delivery.assertStillValid();
        delivery.assertStillValid();
        delivery.assertBeforeRelease?.();
      }
      delivery.assertStillValid();
      expect(observations).toBe(3);
    } finally {
      h.observe = undefined;
      exited.resolve();
      await lifecycle.dispose();
    }
  });

  it.runIf(process.platform === "win32")("pins individually valid long policy paths across the native command-line limit", async () => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const root = mkdtempSync(join(tmpdir(), "shell-long-policy-"));
    const lifecycle = createContainedShellLifecycle();
    relay();
    const transport = vi.spyOn(policyPipe, "openMxcPolicyPipe").mockResolvedValue({ bindChild: () => {}, release: async () => {} });
    try {
      const deep = join(root, ...Array.from({ length: 5 }, () => "x".repeat(220)));
      const paths = Array.from({ length: 32 }, (_, index) => join(deep, `grant ${index}`));
      for (const path of paths) mkdirSync(winPath.toNamespacedPath(path), { recursive: true });
      const launch = await prepareMxcShellLaunch({ ...INPUT, cwd: join(deep, "grant 0"),
        filesystem: { ...INPUT.filesystem, allowWrite: [], allowRead: paths } }, lifecycle);
      expect(launch.argv[1]).toBe("--config");
      launch.activate();
      const bytes = transport.mock.calls[0]?.[0];
      expect(JSON.parse(bytes?.toString() ?? "{}").filesystem.readonlyPaths).toEqual(paths);
    } finally {
      await lifecycle.dispose();
      rmSync(winPath.toNamespacedPath(root), { force: true, recursive: true });
    }
  });

  it.skipIf(process.platform !== "win32")("releases an unused policy pipe with the invocation listener", async () => {
    const release = vi.fn(async () => {});
    vi.spyOn(policyPipe, "openMxcPolicyPipe").mockResolvedValue({ bindChild: () => {}, release });
    relay();
    const lifecycle = createContainedShellLifecycle();
    const launch = await prepareMxcShellLaunch({ ...INPUT, commandLine: "x".repeat(25_000) }, lifecycle);
    expect(launch.argv[1]).toBe("--config");
    expect(await lifecycle.dispose()).toEqual([]);
    expect(release).toHaveBeenCalledOnce();
    expect(await probePort(launch.proxyPort)).toBe("refused");
  });

  it.each(["release", "cancel", "route"] as const)("stops every tunnel at once when %s ends a running invocation, and keeps its ports until the job exits", async (trigger) => {
    const controller = new AbortController();
    let restoreRoute: (() => void) | undefined;
    const invocation = openEgressInvocation({
      kind: "shell", toolName: "powershell", toolUseId: undefined, requiresListener: true,
      context: { sessionId: undefined, workspaceRoot: undefined, approvalSurface: "unavailable" },
    }, { abortSignal: controller.signal });
    const upstream = await echoParentProxy();
    relay(upstream.port);
    const listen = vi.spyOn(net.Server.prototype, "listen");
    const lifecycle = createContainedShellLifecycle();
    const exit = deferred<void>();
    let tunnel: net.Socket | undefined;
    try {
      const launch = await prepareMxcShellLaunch({ ...INPUT, egressToken: invocation.token }, lifecycle);
      // The front listener: the last server bound is the hold on the IPv6 loopback port.
      const server = listen.mock.contexts.at(-2) as net.Server;
      const accepted: net.Socket[] = [];
      server.on("connect", (_request, socket: net.Socket) => accepted.push(socket));
      launch.activate();
      lifecycle.jobStarted(exit.promise);
      tunnel = await openTunnel(launch.proxyPort);
      expect(upstream.received).toBe("ping");
      const tunnelClosed = closed(tunnel);

      if (trigger === "release") invocation.release();
      else if (trigger === "cancel") controller.abort();
      else restoreRoute = endRoute();
      // Before any await: the token names nobody, admission is closed and the tunnel is torn down.
      expect(lifecycle.signal.aborted).toBe(true);
      expect(egressInvocationOwner(invocation.token)).toBeUndefined();
      expect(accepted).toHaveLength(1);
      expect(accepted[0]?.destroyed).toBe(true);
      tunnel.write("after");

      await within(tunnelClosed, "tunnel teardown");
      await within(upstream.drained(), "parent tunnel close");
      expect(upstream.received).toBe("ping");
      expect(await probePort(launch.proxyPort)).toBe("dropped");
      // The job is still running: its ports stay reserved and nothing is closed yet.
      expect(server.listening).toBe(true);
      expect(h.closeRelay).not.toHaveBeenCalled();
      exit.resolve();
      expect(await lifecycle.dispose()).toEqual([]);
      expect(server.listening).toBe(false);
      expect(h.closeRelay).toHaveBeenCalledOnce();
      expect(await probePort(launch.proxyPort)).toBe("refused");
    } finally {
      exit.resolve();
      tunnel?.destroy();
      await lifecycle.dispose();
      invocation.release();
      await upstream.close();
      restoreRoute?.();
    }
  });

  it.skipIf(process.platform !== "win32").each(["release", "cancel", "route"] as const)("releases the policy pipe even when a release observer throws during %s", async (trigger) => {
    const controller = new AbortController();
    let restoreRoute: (() => void) | undefined;
    const invocation = openEgressInvocation({
      kind: "shell", toolName: "powershell", toolUseId: undefined, requiresListener: true,
      context: { sessionId: undefined, workspaceRoot: undefined, approvalSurface: "unavailable" },
    }, { abortSignal: controller.signal });
    const releasePipe = vi.fn(async () => {});
    vi.spyOn(policyPipe, "openMxcPolicyPipe").mockResolvedValue({ bindChild: () => {}, release: releasePipe });
    relay();
    const failure = new Error("Invocation release observer failed");
    const unsubscribe = onEgressInvocationReleased((token) => {
      if (token === invocation.token) throw failure;
    });
    const lifecycle = createContainedShellLifecycle();
    try {
      const launch = await prepareMxcShellLaunch({ ...INPUT, egressToken: invocation.token, commandLine: "x".repeat(25_000) }, lifecycle);
      if (trigger === "release") launch.activate();
      else if (trigger === "cancel") controller.abort();
      else restoreRoute = endRoute();
      const released = await lifecycle.dispose();
      expect(released).toEqual([failure]);
      expect(releasePipe).toHaveBeenCalledOnce();
      expect(h.closeRelay).toHaveBeenCalledOnce();
      expect(await probePort(launch.proxyPort)).toBe("refused");
      expect(await lifecycle.dispose()).toBe(released);
      expect(releasePipe).toHaveBeenCalledOnce();
      expect(h.closeRelay).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
      await lifecycle.dispose();
      invocation.release();
      restoreRoute?.();
    }
  });
});

describe("rowsWithinLaunchScope", () => {
  it("keeps rows at, above or beneath a root and drops the rest; patterns and relative spellings stay", () => {
    const roots = [String.raw`C:\t\ave-ps-parse-1`, String.raw`C:\rt\homes\h1`];
    expect(rowsWithinLaunchScope([
      String.raw`C:\t\ave-ps-parse-1`, "c:/T/ave-ps-parse-1/x", String.raw`C:\t`, String.raw`C:\rt\homes\h1\.git`, "C:\\rt\\",
      "C:\\Users\\alice\\.ssh\\", String.raw`C:\t\ave-ps-parse-10`, String.raw`C:\rt\homes\h2`, String.raw`C:\**\.env`, String.raw`~\.aws`,
    ], roots)).toEqual([
      String.raw`C:\t\ave-ps-parse-1`, "c:/T/ave-ps-parse-1/x", String.raw`C:\t`, String.raw`C:\rt\homes\h1\.git`, "C:\\rt\\",
      String.raw`C:\**\.env`, String.raw`~\.aws`,
    ]);
  });
});
