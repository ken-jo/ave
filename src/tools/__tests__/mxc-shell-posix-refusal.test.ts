import { savedFileDenies } from "../../permissions/rules/scoped-rule-matcher.js";
import { COMMAND_LINE } from "../../__tests__/support/turn-start.js";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVerifiedAveHomePrivacy as installVerifiedAveHomePrivacy } from "../../__tests__/support/ave-home-privacy.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { configureHostResources } from "../../main/host-resources.js";
import { configureEnclosingRepository } from "../../permissions/enclosing-repository-discovery.js";
import { enclosingGitMetadataRows } from "../../permissions/enclosing-repository-policy.js";
import { createAveHomeBoundarySnapshot } from "../../permissions/ave-home-boundary-snapshot.js";
import { registerUnattendedStage, endUnattendedStage } from "../../permissions/unattended-lane-registry.js";
import { openEgressInvocation } from "../../permissions/egress-invocations.js";
import { startEgressRelayService, stopEgressRelayService } from "../../permissions/egress-relay/relay.js";
import * as posixPolicy from "../../permissions/mxc-posix.js";
import { __resetActiveSandboxCapabilityForTest, setActiveSandboxCapability } from "../../permissions/sandbox-capability.js";
import { captureShellWorkingDirectoryIdentity } from "../../permissions/shell-working-directory-identity.js";
import * as policyHome from "../../shared/policy-home.js";
import * as filesystem from "../../shared/shell-filesystem-path.js";
import { createContainedShellLifecycle } from "../contained-shell-lifecycle.js";
import { prepareMxcPosixShellLaunch, startWaitingPosixShell } from "../mxc-posix-shell-launch.js";
import { createPrivateReadHome } from "../../permissions/sandbox-process-home.js";
import { forgetIssuedContainerHome, issuePrivateRead, liveSandboxProcessHomes, recordIssuedContainerHome } from "../../permissions/sandbox-home-registry.js";

const harness = vi.hoisted(() => ({
  route: { kind: "os-sandbox", platform: "darwin", confidence: "verified", reason: "Contained shell" },
  readRoute: vi.fn(),
  requireRoot: vi.fn(),
  startSupervisor: vi.fn(),
  recordOwner: vi.fn(),
  hostSpawn: vi.fn(() => { throw new Error("The host was asked to start a contained command"); }),
}));

vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: harness.hostSpawn,
}));
vi.mock("../../permissions/sandbox-capability.js", async original => ({
  ...await original<typeof import("../../permissions/sandbox-capability.js")>(),
  detectMxcShellCapability: harness.readRoute,
}));
vi.mock("../../permissions/mxc-runtime-root.js", async original => ({
  ...await original<typeof import("../../permissions/mxc-runtime-root.js")>(),
  requireMxcContainerStartRoot: harness.requireRoot,
}));
vi.mock("../../permissions/mxc-shell-supervisor-client.js", async original => ({
  ...await original<typeof import("../../permissions/mxc-shell-supervisor-client.js")>(),
  startMxcShellSupervisor: harness.startSupervisor,
}));
vi.mock("../../permissions/mxc-background-shell-marker.js", async original => ({
  ...await original<typeof import("../../permissions/mxc-background-shell-marker.js")>(),
  recordMxcBackgroundShell: harness.recordOwner,
}));
// Drive-letter paths cannot be ranked as POSIX grants. Keep staging and admission real for the marker tests.
vi.mock("../../permissions/mxc-macos.js", async original => {
  const actual = await original<typeof import("../../permissions/mxc-macos.js")>();
  return process.platform !== "win32" ? actual : {
    ...actual,
    buildSeatbeltShellRequest: ({ cwd }: { cwd: string }) => ({ request: { process: { cwd } }, grants: { readwrite: [] } }),
  };
});

installVerifiedAveHomePrivacy();
const host = process.platform;
const posixIt = it.runIf(host === "darwin" || host === "linux");

let root: string;
let cwd: string;
let runtimeRoot: string;
let lifecycle: ReturnType<typeof createContainedShellLifecycle>;
let invocation: ReturnType<typeof openEgressInvocation>;

beforeEach(() => {
  vi.clearAllMocks();
  setProcessPlatform("darwin");
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-posix-refusal-")));
  cwd = join(root, "workspace");
  // One instance's root inside the shared runtime parent, as at runtime: the area every instance's root shares
  // (the parent) is disjoint from the workspace, so the launch reaches the refusal each case is about.
  runtimeRoot = join(root, "cache", "mxc-runtime", "0123abcd");
  mkdirSync(cwd);
  mkdirSync(runtimeRoot, { recursive: true });
  harness.readRoute.mockReset().mockReturnValue(harness.route);
  harness.requireRoot.mockReset().mockReturnValue(runtimeRoot);
  harness.startSupervisor.mockReset();
  harness.recordOwner.mockReset();
  lifecycle = createContainedShellLifecycle();
  invocation = openEgressInvocation({
    kind: "shell", toolName: "bash", toolUseId: undefined, requiresListener: true,
    context: { sessionId: undefined, workspaceRoot: cwd, approvalSurface: "unavailable" },
  });
  startEgressRelayService({ ask: async () => false });
});

afterEach(async () => {
  try {
    expect(await lifecycle.dispose()).toEqual([]);
    expect(harness.hostSpawn).not.toHaveBeenCalled();
  } finally {
    configureEnclosingRepository(() => false);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    invocation.release();
    await stopEgressRelayService();
    setProcessPlatform(host);
    rmSync(root, { recursive: true, force: true });
  }
});

const prepare = (options: Partial<Parameters<typeof prepareMxcPosixShellLaunch>[0]> = {}) =>
  prepareMxcPosixShellLaunch({ savedFileDenies: undefined, secretsClosedIn: undefined,
    cwd, egressToken: invocation.token, commandLine: "printf control", env: { PATH: "/usr/bin:/bin" },
    allowRead: [cwd], allowWrite: [cwd], denyRead: [], floorPierces: [], timeoutMs: 0,
    ...options,
  }, lifecycle);
const authorize = async (grant: () => boolean) => grant();

const MODES = ["attended", "headless", "unattended"] as const;

function launchSession(mode: typeof MODES[number]) {
  const sessionId = `shell-${mode}`;
  invocation.release();
  invocation = openEgressInvocation({
    kind: "shell", toolName: "bash", toolUseId: undefined, requiresListener: true,
    context: {
      sessionId, workspaceRoot: cwd, headless: mode === "headless", permissionContext: mode === "unattended" ? { start: COMMAND_LINE } : {},
      approvalSurface: mode === "attended" ? "interactive" : "unavailable",
    },
  });
  if (mode === "unattended") {
    registerUnattendedStage(sessionId, {
      runKey: "run", stageId: "stage", workspaceRoot: cwd,
      envelope: {
        tools: [], readRoots: [], writePaths: [], commands: [], network: [], mcpReadOnlyTools: [],
        mcpGenerationTools: [], pluginGenerationTools: [], outputs: [], budget: { rounds: 1, minutes: 1, costUsd: 0 },
      },
      isolation: { proven: true, profile: { readDenyRoots: [], readRoots: [cwd], writeRoots: [cwd] } },
    });
    lifecycle.defer(() => endUnattendedStage(sessionId));
  }
  return createAveHomeBoundarySnapshot(sessionId);
}

it.each(MODES)("refuses a linked marker of the project before staging (%s)", async mode => {
  const marker = join(cwd, ".git");
  symlinkSync(root, marker, host === "win32" ? "junction" : "dir");
  lifecycle.defer(() => unlinkSync(marker));
  await expect(launchSession(mode).run(() => prepare())).rejects.toThrow("Linked sandbox Git markers are unsupported");
  expect(readdirSync(runtimeRoot)).toEqual([]);
  expect(harness.startSupervisor).not.toHaveBeenCalled();
});

describe("POSIX container launch requests and refusals", () => {
  const EXTERNAL_MODES = ["linked worktree with external metadata", "linked worktree with external common directory",
    "gitfile-backed submodule with external metadata"] as const;
  const BASELINE_MODES = ["setting off", ...EXTERNAL_MODES] as const;
  const REQUEST_MODES = [...MODES, "attended with enclosing repository", ...EXTERNAL_MODES] as const;

  posixIt.each(BASELINE_MODES)("stages the baseline request with %s", async mode => {
    await checkRequest(mode, undefined);
  });

  posixIt.each(REQUEST_MODES)("stages the expected request with %s", async mode => {
    const session = mode === "attended with enclosing repository" ? launchSession("attended")
      : mode === "attended" || mode === "headless" || mode === "unattended" ? launchSession(mode) : createAveHomeBoundarySnapshot();
    await checkRequest(mode, session);
  });

  async function checkRequest(
    mode: typeof BASELINE_MODES[number] | typeof REQUEST_MODES[number],
    session: ReturnType<typeof createAveHomeBoundarySnapshot> | undefined,
  ) {
    const control = mode === "attended with enclosing repository";
    const local = control || mode === "unattended";
    const external = EXTERNAL_MODES.some(value => value === mode);
    configureEnclosingRepository(() => local || external);
    const marker = join(root, ".git");
    if (!external) {
      mkdirSync(marker);
      if (session) {
        for (let i = 0; i < 300; i++) writeFileSync(join(cwd, String(i)), "");
      }
    }
    const home = join(root, "profile");
    const state = join(root, "ave-home");
    mkdirSync(home);
    mkdirSync(state);
    configureHostResources({ resourcePath: join(root, "resources"), isPackaged: false });
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
    vi.stubEnv("AVE_HOME", state);
    vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([home]);
    vi.spyOn(posixPolicy, "posixPathFoldsCase").mockReturnValue(false);
    // The reference volume has no system symlinks. Keep the physical walk real inside the fixture.
    const fixturePath = (path: string) => path === root || path.startsWith(`${root}/`);
    const { inspectPhysicalFilesystemPath, resolvePhysicalFilesystemPath } = filesystem;
    vi.spyOn(filesystem, "inspectPhysicalFilesystemPath").mockImplementation((path, ...args) =>
      fixturePath(path) ? inspectPhysicalFilesystemPath(path, ...args)
        : { path, firstMissingPath: undefined, unresolvedParentTraversal: false, routingSymlinkPaths: [] });
    vi.spyOn(filesystem, "resolvePhysicalFilesystemPath").mockImplementation((path, ...args) =>
      fixturePath(path) ? resolvePhysicalFilesystemPath(path, ...args) : path);
    const policyLookups = posixPolicy.posixPolicyLookups;
    vi.spyOn(posixPolicy, "posixPolicyLookups").mockImplementation((home, foldsCase) => {
      const lookups = policyLookups(home, foldsCase);
      const ancestor = (path: string) => path === "/" || root.startsWith(`${path}/`);
      return {
        ...lookups,
        canonical: path => fixturePath(path) ? lookups.canonical(path) : path,
        exists: path => ancestor(path) || (fixturePath(path) && lookups.exists(path)),
        readable: path => ancestor(path) || (fixturePath(path) && lookups.readable(path)),
        children: (path, limit) => fixturePath(path) ? lookups.children(path, limit) : [],
      };
    });
    const externalCommon = join(root, "..", "primary", ".git");
    const common = local ? marker : mode === "gitfile-backed submodule with external metadata"
      ? join(externalCommon, "modules", "workspace") : externalCommon;
    const gitdir = mode === "linked worktree with external common directory" ? join(root, "metadata")
      : mode === "linked worktree with external metadata" ? join(common, "worktrees", "workspace") : common;
    const verify = vi.fn();
    // Discovery requires linked entries under the common directory. Supply rows for the local entry
    // to exercise the adapter's independent common-directory check with a synthetic candidate.
    const rowsCommon = mode === "linked worktree with external common directory" ? gitdir : common;
    const enclosingRepository = local || external ? {
      root, marker, markerFile: external, common, gitdir, rows: enclosingGitMetadataRows(gitdir, rowsCommon, []),
      movementPins: local ? [marker] : [marker, gitdir, common], verify,
    } : undefined;
    const input = { cwd, project: cwd, egressToken: invocation.token, commandLine: "printf control",
      env: { PATH: "/usr/bin:/bin" }, allowRead: [cwd], allowWrite: [cwd], denyRead: [], floorPierces: [], timeoutMs: 0 };
    // The protected write floor pins the host runtime's ancestors.
    const originalExecPath = process.execPath;
    process.execPath = "/home/example/.bun/bin/bun";
    const onRefused = vi.fn();
    const stage = () => prepareMxcPosixShellLaunch({ savedFileDenies: undefined, secretsClosedIn: undefined, ...input, enclosingRepository, _onEnclosingRepositoryRefusedForTest: onRefused }, lifecycle);
    const launch = await (session ? session.run(stage) : stage())
      .finally(() => { process.execPath = originalExecPath; });
    const [staging] = readdirSync(runtimeRoot);
    if (staging === undefined) throw new Error("Launch did not stage a request");
    const staged = readFileSync(join(runtimeRoot, staging, "request.json"), "utf8");
    expect(launch.narrowedWriteRoots).toEqual([]);
    const request = JSON.parse(staged);
    if (control) {
      expect(onRefused).not.toHaveBeenCalled();
      expect(verify).toHaveBeenCalledOnce();
      expect(launch.holdsHostGit).toBe(true);
      expect(request.filesystem.readwritePaths).toContain(marker);
      expect(request.process.env).toContain("GIT_CONFIG_GLOBAL=/dev/null");
      return;
    }
    if (mode === "unattended") {
      expect(onRefused).toHaveBeenCalledWith("Unattended shell");
      expect(request.filesystem.readwritePaths).toEqual([cwd]);
    }
    const ancestorPins: string[] = [];
    for (let parent = dirname(root); parent !== "/"; parent = dirname(parent)) {
      ancestorPins.push(` (literal "${parent}")`);
    }
    const serializedPins = JSON.stringify(ancestorPins.join("")).slice(1, -1);
    // Captured from the macOS launch path at e9fe029116; the profile's own write denies name the wildcard alone since.
    const fixture = new URL("../../permissions/__tests__/fixtures/seatbelt-shell-request-baseline.txt", import.meta.url);
    // Unattended launches suppress system configuration even without the repository overlay.
    const expectedEnv = ["PATH=/usr/bin:/bin", ...(mode === "unattended" ? ["GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_SYSTEM=/dev/null"] : []),
      // Git's own clean-up ends before the command does.
      "GIT_CONFIG_KEY_0=gc.autoDetach", "GIT_CONFIG_VALUE_0=false", "GIT_CONFIG_KEY_1=maintenance.autoDetach", "GIT_CONFIG_VALUE_1=false", "GIT_CONFIG_COUNT=2"];
    const expected = readFileSync(fixture, "utf8")
      .replace('["PATH=/usr/bin:/bin"]', JSON.stringify(expectedEnv))
      .replace("<TMP_ANCESTOR_PINS>", serializedPins)
      .replaceAll("<TMP_ROOT>", root)
      .replaceAll("<PROXY_PORT>", String(launch.proxyPort));
    expect(`${staged}\n`).toBe(expected);
    expect(launch.holdsHostGit).toBe(false);
    expect(verify).not.toHaveBeenCalled();
  }

  it.runIf(host === "darwin").each([
    ["a profile over its size limit", "profile-size"], ["a folder its owner closed", "filesystem-access"],
  ] as const)("withholds a split write root for %s and still runs", async (_label, reason) => {
    const state = join(cwd, "state");
    const own = join(state, "own");
    const child = join(cwd, "child");
    const other = join(root, "other");
    for (const path of [own, child, other]) mkdirSync(path, { recursive: true });
    writeFileSync(join(state, "private"), "private");
    writeFileSync(join(child, "file"), "ordinary");
    if (reason === "profile-size") for (let index = 0; index < 300; index++) mkdirSync(join(cwd, `folder-${index}`));
    else {
      const closed = join(cwd, "closed");
      mkdirSync(closed);
      chmodSync(closed, 0);
      lifecycle.defer(() => chmodSync(closed, 0o700));
    }
    // The folders above the fixture hold any number of entries, which count toward the split's limits.
    const policyLookups = posixPolicy.posixPolicyLookups;
    vi.spyOn(posixPolicy, "posixPolicyLookups").mockImplementation((home, foldsCase) => {
      const lookups = policyLookups(home, foldsCase);
      return { ...lookups, children: (path, limit) => path === root || path.startsWith(`${root}/`) ? lookups.children(path, limit) : [] };
    });
    // The grant inside the denied folder splits the outer one.
    const launch = await prepareMxcPosixShellLaunch({ savedFileDenies: undefined, secretsClosedIn: undefined,
      cwd, egressToken: invocation.token, commandLine: "printf control", env: { PATH: "/usr/bin:/bin" },
      allowRead: [cwd], allowWrite: [cwd, own, other], denyRead: [state], floorPierces: [], timeoutMs: 0,
    }, lifecycle);
    expect(launch.narrowedWriteRoots).toEqual([{ root: cwd, reason }]);
    const [staging] = readdirSync(runtimeRoot);
    if (staging === undefined) throw new Error("Launch did not stage a request");
    const { filesystem: rows, seatbelt } = JSON.parse(readFileSync(join(runtimeRoot, staging, "request.json"), "utf8"));
    expect(rows.readwritePaths.toSorted()).toEqual([other, own].toSorted());
    if (process.env.AVE_REQUIRE_SANDBOX_CASES === "1") {
      const native = spawnSync("/usr/bin/sandbox-exec", ["-p", seatbelt.profileOverride, "/bin/sh", "-c", [
        '/bin/cat "$1/child/file" || exit 10',
        'echo own > "$2/file" || exit 11',
        'echo other > "$3/file" || exit 12',
        'if (echo new > "$1/new"); then exit 13; fi',
        'if (echo new > "$1/child/file"); then exit 14; fi',
        'if /bin/cat "$1/state/private"; then exit 15; fi',
        'if /bin/chmod 700 "$1/closed"; then exit 16; fi',
      ].join("\n"), "probe", cwd, own, other], { encoding: "utf8", timeout: 15_000, env: { PATH: "/usr/bin:/bin" } });
      expect(native.status, native.stderr).toBe(0);
      expect(existsSync(join(cwd, "new"))).toBe(false);
    }
  });

  posixIt("refuses a working directory inside another instance's runtime root", async () => {
    const other = join(runtimeRoot, "..", "fedc4321");
    mkdirSync(other);
    await expect(prepareMxcPosixShellLaunch({ savedFileDenies: undefined, secretsClosedIn: undefined,
      cwd: other, egressToken: invocation.token, commandLine: "printf control", env: { PATH: "/usr/bin:/bin" },
      allowRead: [cwd], allowWrite: [cwd], denyRead: [], floorPierces: [], timeoutMs: 0,
    }, lifecycle)).rejects.toThrow("Container shell working directory is inside the sandbox runtime root");
    expect(harness.startSupervisor).not.toHaveBeenCalled();
  });

  posixIt("refuses when the container probe has no usable route", async () => {
    harness.readRoute.mockReturnValue(undefined);
    await expect(prepare()).rejects.toThrow("POSIX container shell route is unavailable");
    expect(harness.startSupervisor).not.toHaveBeenCalled();
  });

  posixIt("keeps a supervisor start refusal on the container route", async () => {
    const launch = await prepare();
    harness.startSupervisor.mockImplementation(() => { throw new Error("Container supervisor refused startup"); });
    expect(() => launch.start("test:refusal", authorize, () => true)).toThrow("Container supervisor refused startup");
  });

  posixIt("gives a fresh start the limit up to its go beside the command's own", async () => {
    const launch = await prepare({ timeoutMs: 905_000, startTimeoutMs: 5_000 });
    harness.startSupervisor.mockImplementation(() => { throw new Error("stop here"); });
    expect(() => launch.start("test:limits", authorize, () => true)).toThrow("stop here");
    expect(harness.startSupervisor.mock.lastCall?.[1]).toBe(905_000);
    expect(harness.startSupervisor.mock.lastCall?.at(-1)).toBe(5_000);
  });

  posixIt("refuses when its runtime root is lost before start", async () => {
    const launch = await prepare();
    harness.requireRoot.mockImplementation(() => { throw new Error("Container runtime root is unavailable"); });
    expect(() => launch.start("test:refusal", authorize, () => true)).toThrow("Container runtime root is unavailable");
    expect(harness.startSupervisor).not.toHaveBeenCalled();
  });

  posixIt("refuses an already prepared request if the route has changed", async () => {
    const launch = await prepare();
    harness.readRoute.mockReturnValue({ ...harness.route });
    expect(() => launch.start("test:refusal", authorize, () => true)).toThrow("Container shell route is unavailable");
    expect(harness.startSupervisor).not.toHaveBeenCalled();
  });

  posixIt("refuses when the approved cwd now holds a different directory", async () => {
    const cwdIdentity = captureShellWorkingDirectoryIdentity(cwd);
    expect(cwdIdentity).toBeDefined();
    renameSync(cwd, join(root, "held"));
    mkdirSync(cwd);
    await expect(prepare({ cwdIdentity })).rejects.toThrow("Container shell working directory changed");
    expect(harness.startSupervisor).not.toHaveBeenCalled();
  });

  async function startBackground() {
    const launch = await prepare({ backgroundable: true });
    const grant = vi.fn(() => true);
    harness.startSupervisor.mockImplementation((_request, _timeout, _signal, _revoke, _label, _metadata, authorizeRun) => ({
      child: { pid: 42 },
      completion: Promise.resolve().then(() => authorizeRun(grant)),
    }));
    return { grant, completion: launch.start("test:refusal", authorize, () => true).completion };
  }

  it("declines the workload grant when its background owner cannot be recorded", async () => {
    harness.recordOwner.mockRejectedValue(new Error("Could not record the background shell"));
    const { grant, completion } = await startBackground();
    await expect(completion).rejects.toThrow("Could not record the background shell");
    expect(grant).not.toHaveBeenCalled();
  });

  it("records the background owner while the supervisor starts, and grants only once it is recorded", async () => {
    const marker = deferred<void>();
    harness.recordOwner.mockReturnValue(marker.promise);
    const launch = await prepare({ backgroundable: true });
    const grant = vi.fn(() => true);
    const exited = deferred<{ cleanupUnverified: boolean }>();
    let askGrant!: () => Promise<boolean>;
    harness.startSupervisor.mockImplementation((_request, _timeout, _signal, _revoke, _label, _metadata, authorizeRun) => {
      askGrant = () => authorizeRun(grant);
      return { child: { pid: 42 }, completion: exited.promise };
    });
    launch.start("test:refusal", authorize, () => true).completion.catch(() => {});
    expect(harness.recordOwner).toHaveBeenCalledExactlyOnceWith(expect.any(String), 42, expect.any(String), undefined, lifecycle.signal);
    const granted = askGrant();
    await new Promise(resolve => setImmediate(resolve));
    expect(grant).not.toHaveBeenCalled();
    marker.resolve();
    await expect(granted).resolves.toBe(true);
    expect(grant).toHaveBeenCalledOnce();
    exited.resolve({ cleanupUnverified: false });
  });

  it("refuses a route replacement while the background marker is pending", async () => {
    const started = deferred<void>();
    const marker = deferred<void>();
    harness.recordOwner.mockImplementation(() => {
      started.resolve();
      return marker.promise;
    });
    const { grant, completion } = await startBackground();
    await started.promise;
    expect(grant).not.toHaveBeenCalled();
    harness.readRoute.mockReturnValue({ ...harness.route });
    marker.resolve();
    await expect(completion).rejects.toThrow("Container shell route is unavailable");
    expect(grant).not.toHaveBeenCalled();
  });

  posixIt("refuses to start an interrupted request", async () => {
    const launch = await prepare();
    lifecycle.revoke();
    expect(() => launch.start("test:refusal", authorize, () => true)).toThrow(/aborted/iu);
    expect(harness.startSupervisor).not.toHaveBeenCalled();
  });
});

describe("a private folder of Ave for one command", () => {
  let home = "";
  let folder = "";
  const make = (parent: string): void => {
    home = join(parent, "ave-sandbox-home-private");
    folder = join(home, "bundle-1");
    mkdirSync(folder, { recursive: true });
    recordIssuedContainerHome(home, parent);
    liveSandboxProcessHomes.add(home);
  };
  beforeEach(() => make(join(root, "homes")));
  afterEach(() => { liveSandboxProcessHomes.delete(home); forgetIssuedContainerHome(home); });

  posixIt("is granted to the one launch that claims it", async () => {
    const privateRead = issuePrivateRead(home, folder);
    await expect(prepare({ privateRead, denyRead: [dirname(home)] })).resolves.toBeDefined();
    await expect(prepare({ privateRead, denyRead: [dirname(home)] })).rejects.toThrow("not issued for this command");
  });

  posixIt.each([
    ["the command may write there", () => ({ allowWrite: [cwd, home] })],
    ["a deny lies in it", () => { mkdirSync(join(folder, "closed")); return { denyRead: [join(folder, "closed")] }; }],
    ["it lies in the runtime folder", () => { liveSandboxProcessHomes.delete(home); forgetIssuedContainerHome(home); make(join(dirname(runtimeRoot), "homes")); return {}; }],
  ])("refuses the launch when %s", async (_case, options) => {
    const more = options();
    await expect(prepare({ privateRead: issuePrivateRead(home, folder), ...more })).rejects.toThrow("Private folder cannot be granted");
  });

  posixIt("is granted from a HOME Ave makes for its own files, until that is cleaned up", async () => {
    // The temp folder is reached through a link, as on macOS.
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "temp"));
    vi.stubEnv("TMPDIR", join(root, "temp"));
    const own = createPrivateReadHome();
    const bundle = join(own.path, "bundle-1");
    mkdirSync(bundle);
    const late = issuePrivateRead(own.path, bundle);
    try { await expect(prepare({ privateRead: issuePrivateRead(own.path, bundle) })).resolves.toBeDefined(); } finally { await own.cleanup({ waitForRemoval: true }); }
    await expect(prepare({ privateRead: late })).rejects.toThrow("Private folder");
  });

  it("refuses the launch when its HOME was given back", async () => {
    const privateRead = issuePrivateRead(home, folder);
    liveSandboxProcessHomes.delete(home);
    await expect(prepare({ privateRead })).rejects.toThrow("no longer held");
    expect(harness.startSupervisor).not.toHaveBeenCalled();
  });
});

describe("a macOS shell that waits for its command", () => {
  let waitingLife: ReturnType<typeof createContainedShellLifecycle>;
  const waitingReads = (): string[] => [cwd, "/bin/bash"];
  const waitInput = () => ({ savedFileDenies: undefined, secretsClosedIn: undefined, cwd, env: { PATH: "/usr/bin:/bin" }, allowRead: waitingReads(), allowWrite: [cwd], denyRead: [], floorPierces: [] });

  beforeEach(() => { waitingLife = createContainedShellLifecycle(); });
  afterEach(async () => { expect(await waitingLife.dispose()).toEqual([]); });

  /** Supervisors whose shells wait at their grant and end with their signal. */
  function supervisors() {
    const started: Array<{ request: string; awaitsCommand: boolean; granted: unknown[]; exit: () => void; accepts: boolean }> = [];
    harness.startSupervisor.mockImplementation((start, _timeout, signal: AbortSignal, _revoke, _label, _metadata, authorizeRun) => {
      const ended = deferred<{ code: number; cleanupUnverified: boolean }>();
      const exit = (): void => ended.resolve({ code: 0, cleanupUnverified: false });
      const one = {
        request: readFileSync(start.requestPath, "utf8"), awaitsCommand: start.awaitsCommand === true, granted: [] as unknown[], exit, accepts: true,
      };
      started.push(one);
      signal.addEventListener("abort", exit, { once: true });
      void Promise.resolve().then(() => authorizeRun((command: unknown) => {
        if (!one.accepts) return false;
        one.granted.push(command);
        return true;
      })).then((granted: boolean) => { if (!granted) exit(); }, exit);
      return { child: { pid: 40 + started.length }, completion: ended.promise, readiness: Promise.resolve(true) };
    });
    return started;
  }
  const command = (waiting: Awaited<ReturnType<typeof startWaitingPosixShell>>, options: { allowRead?: string[]; allowWrite?: string[]; denyRead?: string[]; programReads?: string[]; cwd?: string; privateRead?: ReturnType<typeof issuePrivateRead> } = {}) =>
    prepareMxcPosixShellLaunch({
      ...waitInput(), egressToken: invocation.token, commandLine: "exec /bin/bash -c ls", timeoutMs: 5000, backgroundable: true, waiting, ...options,
    }, lifecycle);
  /** What a connection to the shell's address gets: an answer of the proxy, or nothing. */
  const ask = (port: number) => new Promise<string>((resolve) => {
    const socket = connect(port, "127.0.0.1");
    let answer = "";
    socket.on("connect", () => socket.write("GET http://ave-made-up.invalid/ HTTP/1.1\r\nHost: ave-made-up.invalid\r\nConnection: close\r\n\r\n"));
    socket.on("data", (bytes) => { answer += String(bytes); });
    socket.on("error", () => {});
    socket.on("close", () => resolve(answer.split("\r\n")[0] ?? ""));
  });

  posixIt("runs the command in the waiting shell when its rules, worked out again, are the same", async () => {
    const started = supervisors();
    const waiting = await startWaitingPosixShell(waitInput(), waitingLife);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ awaitsCommand: true, granted: [] });
    expect(JSON.parse(started[0]?.request ?? "").process).toMatchObject({ commandLine: "", timeout: 0 });

    const launch = await command(waiting);
    expect(started[0]?.granted).toEqual([]);
    const run = launch.start("test:waiting", authorize, () => true);
    await expect("granted" in run && run.granted).resolves.toBe("sent");
    expect(started).toHaveLength(1);
    expect(started[0]?.granted).toEqual([{ commandLine: "exec /bin/bash -c ls", timeoutMs: 5000 }]);
    started[0]?.exit();
    await run.completion;
  });

  posixIt("refuses every connection until the go, and again after the command's end", async () => {
    supervisors();
    const waiting = await startWaitingPosixShell(waitInput(), waitingLife);
    await expect(ask(waiting.proxy.port)).resolves.toBe("");
    const launch = await command(waiting);
    await expect(ask(waiting.proxy.port)).resolves.toBe("");
    const run = launch.start("test:waiting", authorize, () => true);
    await expect("granted" in run && run.granted).resolves.toBe("sent");
    await expect(ask(waiting.proxy.port)).resolves.toMatch(/^HTTP\/1\.1 /u);
    lifecycle.revoke();
    await expect(ask(waiting.proxy.port)).resolves.toBe("");
  });

  posixIt("ends the waiting shell, its address too, when one rule differs, and starts the command as ever", async () => {
    const started = supervisors();
    const waiting = await startWaitingPosixShell(waitInput(), waitingLife);
    const other = join(root, "other");
    mkdirSync(other);
    const launch = await command(waiting, { allowWrite: [cwd, other] });
    expect(waitingLife.signal.aborted).toBe(true);
    await expect(ask(waiting.proxy.port)).resolves.toBe("");
    const run = launch.start("test:waiting", authorize, () => true);
    expect("granted" in run).toBe(false);
    await vi.waitFor(() => expect(started[1]?.granted).toEqual([undefined]));
    expect(started[0]?.granted).toEqual([]);
    expect(started[1]?.awaitsCommand).toBe(false);
    expect(JSON.parse(started[1]?.request ?? "").process).toMatchObject({ commandLine: "exec /bin/bash -c ls", timeout: 5000 });
    started[1]?.exit();
    await run.completion;
  });

  posixIt("starts a command with a private folder on its own, even when the folder counts among its programs", async () => {
    const started = supervisors();
    const home = join(root, "homes", "ave-sandbox-home-private");
    const folder = join(home, "bundle-1");
    mkdirSync(folder, { recursive: true });
    recordIssuedContainerHome(home, dirname(home));
    liveSandboxProcessHomes.add(home);
    try {
      const closed = { denyRead: [dirname(home)] };
      const waiting = await startWaitingPosixShell({ ...waitInput(), ...closed }, waitingLife);
      const launch = await command(waiting, { ...closed, privateRead: issuePrivateRead(home, folder), programReads: [folder] });
      expect(waitingLife.signal.aborted).toBe(true);
      const run = launch.start("test:waiting", authorize, () => true);
      expect("granted" in run).toBe(false);
      await vi.waitFor(() => expect(started[1]?.granted).toEqual([undefined]));
      expect(started[0]?.granted).toEqual([]);
      expect(started[0]?.request).not.toContain("bundle-1");
      expect(started[1]?.request).toContain("bundle-1");
      lifecycle.revoke();
      await run.completion;
    } finally {
      liveSandboxProcessHomes.delete(home);
      forgetIssuedContainerHome(home);
    }
  });

  posixIt("does not count the command's own programs as a difference", async () => {
    supervisors();
    const waiting = await startWaitingPosixShell(waitInput(), waitingLife);
    const launch = await command(waiting, { allowRead: [cwd, "/bin/cat", "/bin/bash"], programReads: ["/bin/cat"] });
    expect(launch.fromWaiting).toBe(true);
  });

  posixIt.each([
    [["Read(a.txt)"], ["Read(a.txt)"], true], [[], ["Read(a.txt)"], false], [["Read(a.txt)"], [], false], [["Read(a.txt)"], ["Edit(a.txt)"], false],
  ])("started under the saved file rules %j is for a command under %j: %s", async (waits, comes, taken) => {
    supervisors();
    const under = (patterns: string[]) => {
      const denies = savedFileDenies(cwd, patterns.map(pattern => ({ pattern, action: "deny" as const })));
      return { ...waitInput(), savedFileDenies: denies };
    };
    const waiting = await startWaitingPosixShell(under(waits), waitingLife);
    const launch = await prepareMxcPosixShellLaunch({ ...under(comes), egressToken: invocation.token, commandLine: "exec /bin/bash -c ls",
      timeoutMs: 5000, backgroundable: true, waiting }, lifecycle);
    expect(launch.fromWaiting).toBe(taken);
  });

  posixIt("is not for a command whose program its rules do not open, though the command's own line would", async () => {
    supervisors();
    const closed = join(root, "closed");
    const program = join(closed, "tools", "program");
    mkdirSync(join(closed, "tools"), { recursive: true });
    writeFileSync(program, "");
    const rules = { ...waitInput(), denyRead: [closed] };
    const waiting = await startWaitingPosixShell(rules, waitingLife);
    const launch = await command(waiting, { denyRead: [closed], allowRead: [cwd, program, "/bin/bash"], programReads: [program] });
    expect(launch.fromWaiting).toBe(false);
  });

  posixIt.each([
    ["a link set to another file", (program: string, other: string) => { unlinkSync(program); symlinkSync(other, program); }],
    ["another file of the same name", (program: string, other: string) => { unlinkSync(program); renameSync(other, program); }],
    ["no file at all", (program: string) => { unlinkSync(program); }],
  ])("loses the command to a start of its own when its program is %s at the go", async (_name, change) => {
    const started = supervisors();
    const program = join(cwd, "program");
    const other = join(cwd, "other");
    writeFileSync(join(cwd, "first"), "one");
    symlinkSync(join(cwd, "first"), program);
    writeFileSync(other, "two");
    const allowRead = [cwd, program, "/bin/bash"];
    const launch = await command(await startWaitingPosixShell(waitInput(), waitingLife), { allowRead, programReads: [program] });
    expect(launch.fromWaiting).toBe(true);
    change(program, other);
    const run = launch.start("test:waiting", authorize, () => true);
    await expect("granted" in run && run.granted).resolves.toBe("lost");
    await run.completion;
    expect(started[0]?.granted).toEqual([]);
  });

  // The rules name the main repository's folders by path, so their text stays the same while another folder takes one's place.
  posixIt.each((["take-over", "go"] as const).flatMap(moment => ([
    ["the worktree's link names another repository", (project: string) => writeFileSync(join(project, ".git"), `gitdir: ${join(project, "elsewhere")}\n`)],
    ["another folder lies at the place of one of the four", (_project: string, store: string) => {
      renameSync(join(store, "refs", "heads"), join(store, "heads.old"));
      mkdirSync(join(store, "refs", "heads"));
    }],
  ] as const).map(([name, change]) => [name, moment, change] as const)))("starts a shell of the command's own when %s while one waits, before the %s", async (_name, moment, change) => {
    const started = supervisors();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-waiting-worktree-")));
    const life = createContainedShellLifecycle();
    try {
      const main = join(root, "main"), project = join(root, "project"), store = join(main, ".git");
      const git = (...args: string[]) => execFileSync("git", ["-C", main, "-c", "user.name=Alice Example", "-c", "user.email=alice@example.invalid", ...args], { stdio: "ignore" });
      mkdirSync(main);
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "first");
      git("worktree", "add", "-q", "-b", "topic", project);
      const rules = { cwd: project, allowRead: [project, "/bin/bash"], allowWrite: [project] };
      const waiting = await startWaitingPosixShell({ ...waitInput(), ...rules }, life);
      expect(JSON.parse(started[0]?.request ?? "").filesystem.readwritePaths).toContain(join(store, "refs", "heads"));
      if (moment === "take-over") change(project, store);
      const launch = await command(waiting, rules);
      expect(launch.fromWaiting, moment).toBe(moment === "go");
      if (moment === "go") {
        change(project, store);
        const run = launch.start("test:waiting", authorize, () => true);
        await expect("granted" in run && run.granted).resolves.toBe("lost");
        await run.completion;
      }
      expect(started[0]?.granted, moment).toEqual([]);
    } finally {
      await life.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  posixIt("ends with a change of the sandbox status that takes its route", async () => {
    supervisors();
    const waiting = await startWaitingPosixShell(waitInput(), waitingLife);
    setActiveSandboxCapability({ kind: "os-sandbox", platform: "darwin", confidence: "verified", reason: "same route",
      confines: { filesystem: true, process: true, network: true } });
    expect(waitingLife.signal.aborted).toBe(false);
    harness.readRoute.mockReturnValue(undefined);
    __resetActiveSandboxCapabilityForTest();
    setActiveSandboxCapability({ kind: "none", platform: "darwin", confidence: "verified", reason: "gone",
      confines: { filesystem: false, process: false, network: false } });
    expect(waitingLife.signal.aborted).toBe(true);
    await expect(ask(waiting.proxy.port)).resolves.toBe("");
    __resetActiveSandboxCapabilityForTest();
  });

  posixIt.each([["unattended", true], ["attended", false]] as const)("holds an unattended command to its own rules: a shell started %s", async (mode, fits) => {
    supervisors();
    const unattended = launchSession("unattended");
    const starting = mode === "unattended" ? unattended : createAveHomeBoundarySnapshot("shell-attended");
    const waiting = await starting.run(() => startWaitingPosixShell(waitInput(), waitingLife));
    const launch = await unattended.run(() => command(waiting));
    expect(launch.fromWaiting).toBe(fits);
  });

  posixIt("starts the command as ever when the waiting shell ended before the take-over, with the one relay it has", async () => {
    const started = supervisors();
    const waiting = await startWaitingPosixShell(waitInput(), waitingLife);
    waitingLife.revoke();
    const launch = await command(waiting, { allowRead: [cwd, "/bin/cat", "/bin/bash"], programReads: ["/bin/cat"] });
    expect(launch.fromWaiting).toBe(false);
    const run = launch.start("test:waiting", authorize, () => true);
    await vi.waitFor(() => expect(started[1]?.granted).toEqual([undefined]));
    // An ordinary start keeps the line of the command's program, under its resolved path (on Linux /bin is often a link).
    expect(JSON.parse(started[1]?.request ?? "").filesystem.readonlyPaths).toContain(realpathSync("/bin/cat"));
    started[1]?.exit();
    await run.completion;
  });

  posixIt("calls the shell lost, with nothing sent, when it ends or refuses at the go, and refused when the caller says no", async () => {
    const started = supervisors();
    const waiting = await startWaitingPosixShell(waitInput(), waitingLife);
    const launch = await command(waiting);
    if (started[0]) started[0].accepts = false;
    const run = launch.start("test:waiting", authorize, () => true);
    await expect("granted" in run && run.granted).resolves.toBe("lost");
    await run.completion;
    expect(started[0]?.granted).toEqual([]);
  });

  posixIt("keeps the caller's own refusal at the go a refusal", async () => {
    const started = supervisors();
    const launch = await command(await startWaitingPosixShell(waitInput(), waitingLife));
    const run = launch.start("test:waiting", async () => false, () => true);
    await expect("granted" in run && run.granted).resolves.toBe("refused");
    await run.completion;
    expect(started[0]?.granted).toEqual([]);
  });
});
