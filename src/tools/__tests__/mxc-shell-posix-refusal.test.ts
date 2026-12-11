import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVerifiedAveHomePrivacy as installVerifiedAveHomePrivacy } from "../../__tests__/support/ave-home-privacy.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { openEgressInvocation } from "../../permissions/egress-invocations.js";
import { startEgressRelayService, stopEgressRelayService } from "../../permissions/egress-relay/relay.js";
import { captureShellWorkingDirectoryIdentity } from "../../permissions/shell-working-directory-identity.js";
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

installVerifiedAveHomePrivacy();
const host = process.platform;

describe.runIf(host === "darwin" || host === "linux")("a refused POSIX container launch starts no host command", () => {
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

  it("refuses a working directory inside another instance's runtime root", async () => {
    const other = join(runtimeRoot, "..", "fedc4321");
    mkdirSync(other);
    await expect(prepareMxcPosixShellLaunch({
      cwd: other, egressToken: invocation.token, commandLine: "printf control", env: { PATH: "/usr/bin:/bin" },
      allowRead: [cwd], allowWrite: [cwd], denyRead: [], floorPierces: [], timeoutMs: 0,
    }, lifecycle)).rejects.toThrow("Container shell working directory is inside the sandbox runtime root");
    expect(harness.startSupervisor).not.toHaveBeenCalled();
  });

  it("refuses when the container probe has no usable route", async () => {
    harness.readRoute.mockReturnValue(undefined);
    await expect(prepare()).rejects.toThrow("POSIX container shell route is unavailable");
    expect(harness.startSupervisor).not.toHaveBeenCalled();
  });

  it("keeps a supervisor start refusal on the container route", async () => {
    const launch = await prepare();
    harness.startSupervisor.mockImplementation(() => { throw new Error("Container supervisor refused startup"); });
    expect(() => launch.start("test:refusal", authorize, () => true)).toThrow("Container supervisor refused startup");
  });

  it("refuses when its runtime root is lost before start", async () => {
    const launch = await prepare();
    harness.requireRoot.mockImplementation(() => { throw new Error("Container runtime root is unavailable"); });
    expect(() => launch.start("test:refusal", authorize, () => true)).toThrow("Container runtime root is unavailable");
    expect(harness.startSupervisor).not.toHaveBeenCalled();
  });

  it("refuses an already prepared request if the route has changed", async () => {
    const launch = await prepare();
    harness.readRoute.mockReturnValue({ ...harness.route });
    expect(() => launch.start("test:refusal", authorize, () => true)).toThrow("Container shell route is unavailable");
    expect(harness.startSupervisor).not.toHaveBeenCalled();
  });

  it("refuses when the approved cwd now holds a different directory", async () => {
    const cwdIdentity = captureShellWorkingDirectoryIdentity(cwd);
    expect(cwdIdentity).toBeDefined();
    renameSync(cwd, join(root, "held"));
    mkdirSync(cwd);
    await expect(prepare({ cwdIdentity })).rejects.toThrow("Container shell working directory changed");
    expect(harness.startSupervisor).not.toHaveBeenCalled();
  });

  it("declines the workload grant when its background owner cannot be recorded", async () => {
    const launch = await prepare({ backgroundable: true });
    const grant = vi.fn(() => true);
    harness.recordOwner.mockImplementation(() => { throw new Error("Could not record the background shell"); });
    harness.startSupervisor.mockImplementation((_request, _timeout, _signal, _revoke, _label, _metadata, authorizeRun) => ({
      child: { pid: 42 },
      completion: Promise.resolve().then(() => authorizeRun(grant)),
    }));
    await expect(launch.start("test:refusal", authorize, () => true).completion).rejects.toThrow("Could not record the background shell");
    expect(grant).not.toHaveBeenCalled();
  });

  it("refuses to start an interrupted request", async () => {
    const launch = await prepare();
    lifecycle.revoke();
    expect(() => launch.start("test:refusal", authorize, () => true)).toThrow(/aborted/iu);
    expect(harness.startSupervisor).not.toHaveBeenCalled();
  });
});
