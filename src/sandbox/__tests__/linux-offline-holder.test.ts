import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { liveEgressInvocationCount } from "../../permissions/egress-invocations.js";
import { setProvenLinuxHolderRoute, type ProvenLinuxHolderRoute } from "../../permissions/linux-holder-route.js";
import { MxcProcessCleanupError } from "../../permissions/mxc-extension-errors.js";
import { __resetOfflineHolderQuarantineForTest, spawnLinuxOfflineHolder } from "../wrap-bundled-command.js";

const hooks = vi.hoisted(() => ({
  create: vi.fn(), remove: vi.fn(), capture: vi.fn(), start: vi.fn(), ready: true,
}));
vi.mock("../../permissions/asrt-sandbox.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../permissions/asrt-sandbox.js")>(),
  isOfflineHolderConfinementActive: () => hooks.ready,
}));
vi.mock("../../permissions/mxc-runtime-root.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../permissions/mxc-runtime-root.js")>(),
  requireMxcContainerStartRoot: () => "/fixture/runtime",
  assertMxcPosixStagingParentReady: vi.fn(), checkLinuxSocketNamespaceForMask: vi.fn(), assertMxcRunStagingOwnerAvailable: vi.fn(),
  createMxcRunStaging: hooks.create, removeMxcRunStaging: hooks.remove,
}));
vi.mock("../../permissions/mxc-linux-holder-launch.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../permissions/mxc-linux-holder-launch.js")>(),
  assertLinuxCaptureFolder: vi.fn(), assertLinuxHolderBwrapIdentity: vi.fn(),
}));
vi.mock("../../permissions/holder-admission-linux.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../permissions/holder-admission-linux.js")>(),
  captureLinuxHolderRows: hooks.capture, startLinuxContainerHolder: hooks.start,
}));

const HOST_PLATFORM = process.platform;
const ROOT = "/fixture/holder";
const STAGING = { root: ROOT, home: `${ROOT}/home`, temp: `${ROOT}/temp` };
const ONLINE_ROUTE: ProvenLinuxHolderRoute = {
  programs: { launcher: "/fixture/launcher", helper: "/fixture/filter", env: {}, validate() {} },
  helperSha256: "fixture-filter", captureFolder: "/fixture/capture", bwrap: { path: "/fixture/bwrap", identity: "fixture-bwrap" },
};
const OFFLINE_ROUTE = { ...ONLINE_ROUTE, offlineProven: true } as const;
// The holder's executable is measured as a POSIX path on the host's real file system. A Windows host has no file this
// suite can name that way (its own interpreter is spelled with a drive letter), so the cases that reach the measurement
// run on POSIX hosts only; the refusals in front of it, the Windows-spelled path included, run everywhere.
const measured = it.skipIf(HOST_PLATFORM === "win32");
const launch = (command = process.execPath) => spawnLinuxOfflineHolder({
  label: "inference", command, args: ["/fixture/child.js"],
  baseEnv: { ELECTRON_RUN_AS_NODE: "1", HTTPS_PROXY: "http://127.0.0.1:3128", TEST_SECRET: "fixture" },
  holderEnv: { ORT_DISABLE_TELEMETRY: "1", http_proxy: "http://127.0.0.1:3128" },
  signal: new AbortController().signal,
});

describe("Linux host-owned offline holder", () => {
  beforeEach(() => {
    setProcessPlatform("linux");
    setProvenLinuxHolderRoute(OFFLINE_ROUTE);
    hooks.ready = true;
    hooks.create.mockReturnValue(STAGING);
    hooks.capture.mockResolvedValue({ fixture: "rows" });
  });
  afterEach(() => {
    setProcessPlatform(HOST_PLATFORM);
    setProvenLinuxHolderRoute(undefined);
    __resetOfflineHolderQuarantineForTest();
    vi.resetAllMocks();
  });

  measured("passes private HOME and temp only, opens no egress invocation, and removes staging once after a verified stop", async () => {
    const process = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), completion: Promise.resolve({ code: 0, signal: null }) };
    const dispose = vi.fn(async () => { expect(hooks.remove).not.toHaveBeenCalled(); });
    hooks.start.mockImplementation(async input => {
      input.recheck();
      input.assertGrants({ readwrite: [STAGING.home, STAGING.temp] });
      expect(() => input.assertGrants({ readwrite: [STAGING.root] })).toThrow("write grants exceed");
      return { process, dispose };
    });
    const before = liveEgressInvocationCount();
    const holder = await launch();
    expect(hooks.capture).toHaveBeenCalledOnce();
    expect(hooks.capture).toHaveBeenCalledWith(expect.objectContaining({
      readRoots: [], writeRoots: [STAGING.home, STAGING.temp], floorPierces: [], longLived: true,
    }));
    expect(hooks.start).toHaveBeenCalledWith(expect.objectContaining({
      proxySocket: "offline", cwd: STAGING.home,
      env: {
        ELECTRON_RUN_AS_NODE: "1", ORT_DISABLE_TELEMETRY: "1", HOME: STAGING.home,
        TMPDIR: STAGING.temp, TEMP: STAGING.temp, TMP: STAGING.temp, PWD: STAGING.home,
      },
    }));
    expect(holder.process.stdout).toBe(process.stdout);
    expect(liveEgressInvocationCount()).toBe(before);
    await Promise.all([holder.release(), holder.release()]);
    expect(dispose).toHaveBeenCalledOnce();
    expect(hooks.remove).toHaveBeenCalledExactlyOnceWith(STAGING);
  });

  it("refuses online-only proof before staging or requesting a start", async () => {
    setProvenLinuxHolderRoute(ONLINE_ROUTE);
    await expect(launch()).rejects.toThrow("Linux offline holder route is not proven");
    expect(hooks.create).not.toHaveBeenCalled();
    expect(hooks.start).not.toHaveBeenCalled();
  });

  it("refuses an executable spelled as a Windows path before requesting a start, and removes the unused staging", async () => {
    await expect(launch(String.raw`C:\Program Files\runtime\node.exe`)).rejects.toThrow("Container executable must be an absolute path");
    expect(hooks.start).not.toHaveBeenCalled();
    expect(hooks.remove).toHaveBeenCalledExactlyOnceWith(STAGING);
  });

  measured("refuses proof revoked at the launch gate and removes the unused staging", async () => {
    hooks.start.mockImplementation(async input => {
      setProvenLinuxHolderRoute(undefined);
      input.recheck();
    });
    await expect(launch()).rejects.toThrow("Linux offline holder route is no longer proven");
    expect(hooks.remove).toHaveBeenCalledExactlyOnceWith(STAGING);
  });

  measured("quarantines after an unverified refusal during startup and retains staging", async () => {
    hooks.start.mockRejectedValueOnce(new MxcProcessCleanupError("termination unverified"));
    await expect(launch()).rejects.toThrow("termination unverified");
    await expect(launch()).rejects.toMatchObject({ code: "holder-quarantined" });
    expect(hooks.create).toHaveBeenCalledOnce();
    expect(hooks.remove).not.toHaveBeenCalled();
  });

  measured("quarantines after an unverified stop and retains staging", async () => {
    hooks.start.mockResolvedValue({
      process: { completion: new Promise(() => {}) },
      dispose: async () => { throw new MxcProcessCleanupError("termination unverified"); },
    });
    const holder = await launch();
    await expect(holder.release()).rejects.toBeInstanceOf(MxcProcessCleanupError);
    await expect(launch()).rejects.toMatchObject({ code: "holder-quarantined" });
    expect(hooks.create).toHaveBeenCalledOnce();
    expect(hooks.remove).not.toHaveBeenCalled();
  });
});
