import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVerifiedAveHomePrivacy as installVerifiedAveHomePrivacy } from "../../__tests__/support/ave-home-privacy.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { configureHostResources } from "../../main/host-resources.js";
import { configureEnclosingRepository } from "../../permissions/enclosing-repository-discovery.js";
import { enclosingGitMetadataRows } from "../../permissions/enclosing-repository-policy.js";
import { openEgressInvocation } from "../../permissions/egress-invocations.js";
import { startEgressRelayService, stopEgressRelayService } from "../../permissions/egress-relay/relay.js";
import * as posixPolicy from "../../permissions/mxc-posix.js";
import { captureShellWorkingDirectoryIdentity } from "../../permissions/shell-working-directory-identity.js";
import * as policyHome from "../../shared/policy-home.js";
import { createContainedShellLifecycle } from "../contained-shell-lifecycle.js";
import { prepareMxcPosixShellLaunch } from "../mxc-posix-shell-launch.js";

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

describe("a refused POSIX container launch starts no host command", () => {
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

  const prepare = (options: { backgroundable?: boolean; cwdIdentity?: ReturnType<typeof captureShellWorkingDirectoryIdentity> } = {}) =>
    prepareMxcPosixShellLaunch({
      cwd, egressToken: invocation.token, commandLine: "printf control", env: { PATH: "/usr/bin:/bin" },
      allowRead: [cwd], allowWrite: [cwd], denyRead: [], floorPierces: [], timeoutMs: 0,
      ...options,
    }, lifecycle);
  const authorize = async (grant: () => boolean) => grant();

  posixIt.each(["setting off", "linked worktree with external metadata", "linked worktree with external common directory",
    "gitfile-backed submodule with external metadata"] as const)("stages the baseline request with %s", async mode => {
    const enabled = mode !== "setting off";
    configureEnclosingRepository(() => enabled);
    const marker = join(root, ".git");
    if (!enabled) mkdirSync(marker);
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
    // The reference uses a case-sensitive volume with the same fixture layout and no host root listing.
    const policyLookups = posixPolicy.posixPolicyLookups;
    vi.spyOn(posixPolicy, "posixPolicyLookups").mockImplementation((home, foldsCase) => {
      const lookups = policyLookups(home, foldsCase);
      const fixturePath = (path: string) => path === root || path.startsWith(`${root}/`);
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
    const common = mode === "gitfile-backed submodule with external metadata"
      ? join(externalCommon, "modules", "workspace") : externalCommon;
    const gitdir = mode === "linked worktree with external common directory" ? join(root, "metadata")
      : mode === "linked worktree with external metadata" ? join(common, "worktrees", "workspace") : common;
    const verify = vi.fn();
    // Discovery requires linked entries under the common directory. Supply rows for the local entry
    // to exercise the adapter's independent common-directory check with a synthetic candidate.
    const rowsCommon = mode === "linked worktree with external common directory" ? gitdir : common;
    const enclosingRepository = enabled ? { root, marker, markerFile: true, common, gitdir,
      rows: enclosingGitMetadataRows(gitdir, rowsCommon, []), movementPins: [marker, gitdir, common], verify } : undefined;
    const input = { cwd, project: cwd, egressToken: invocation.token, commandLine: "printf control",
      env: { PATH: "/usr/bin:/bin" }, allowRead: [cwd], allowWrite: [cwd], denyRead: [], floorPierces: [], timeoutMs: 0 };
    // The protected write floor pins the host runtime's ancestors.
    const originalExecPath = process.execPath;
    process.execPath = "/home/example/.bun/bin/bun";
    const launch = await prepareMxcPosixShellLaunch({ ...input, enclosingRepository }, lifecycle)
      .finally(() => { process.execPath = originalExecPath; });
    const [staging] = readdirSync(runtimeRoot);
    if (staging === undefined) throw new Error("Launch did not stage a request");
    const staged = readFileSync(join(runtimeRoot, staging, "request.json"), "utf8");
    const ancestorPins: string[] = [];
    for (let parent = dirname(root); parent !== "/"; parent = dirname(parent)) {
      ancestorPins.push(` (literal "${parent}")`);
    }
    const serializedPins = JSON.stringify(ancestorPins.join("")).slice(1, -1);
    // Captured from the macOS launch path at e9fe029116.
    const fixture = new URL("../../permissions/__tests__/fixtures/seatbelt-shell-request-baseline.txt", import.meta.url);
    const expected = readFileSync(fixture, "utf8")
      .replace("<TMP_ANCESTOR_PINS>", serializedPins)
      .replaceAll("<TMP_ROOT>", root)
      .replaceAll("<PROXY_PORT>", String(launch.proxyPort));
    expect(`${staged}\n`).toBe(expected);
    expect(launch.holdsHostGit).toBe(false);
    expect(verify).not.toHaveBeenCalled();
  });

  posixIt("refuses a working directory inside another instance's runtime root", async () => {
    const other = join(runtimeRoot, "..", "fedc4321");
    mkdirSync(other);
    await expect(prepareMxcPosixShellLaunch({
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
