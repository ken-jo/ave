import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { openEgressRelay, startEgressRelayService, stopEgressRelayService } from "../egress-relay/relay.js";
import { measurePosixExecutableIdentity } from "../holder-admission-darwin.js";
import {
  _forgetMxcRuntimeRootForTest, createLinuxPrivateSockets, currentMxcRuntimeHost, establishMxcRuntimeRoot,
  linuxPrivateSocketRoots, mxcStagingParent, requireLinuxSocketNamespace, requireMxcContainerStartRoot,
} from "../mxc-runtime-root.js";
import { isOfflineHolderConfinementActive } from "../os-sandbox.js";
import { type ProvenLinuxHolderRoute, setProvenLinuxHolderRoute } from "../linux-holder-route.js";
import { isLinuxSocketFilterProven } from "../mxc-linux.js";
import { requireLinuxOnlineHolderLaunchReadiness, setProvenLinuxShellPrograms } from "../mxc-linux-launch-readiness.js";
import {
  __resetActiveSandboxCapabilityForTest, __resetContainerShellSubstrateForTest, __resetSandboxRequestedAtBootForTest,
  detectMxcShellCapability, getHostShellExecutionPlan, posixContainerOnlyCapability, setActiveSandboxCapability, setContainerShellSubstrate, setLinuxHolderSupport,
  setPluginWorkerConfinementRequestedAtBoot, setShellSandboxRequestedAtBoot,
} from "../sandbox-capability.js";

vi.mock("../os-sandbox.js", async (actual) => ({
  ...await actual<typeof import("../os-sandbox.js")>(),
  isOfflineHolderConfinementActive: vi.fn(),
}));

const HOST_PLATFORM = process.platform;
const host = vi.hoisted(() => ({ temp: "", bootId: "fixture-boot", managedAdmissionOpen: true, holderAdmissionOpen: true }));

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    realpathSync: Object.assign(fs.realpathSync.bind(undefined), {
      native: (path: string) => path === "/tmp" && host.temp !== "" ? host.temp : fs.realpathSync.native(path),
    }),
    lstatSync: ((path: string, options?: Parameters<typeof fs.lstatSync>[1]) => {
      const entry = fs.lstatSync(path, options);
      // Simulate the system-owned temp path while keeping real namespace entries and identities.
      if (entry !== undefined && (host.temp === path || host.temp.startsWith(path === "/" ? path : `${path}/`))) {
        Object.assign(entry, { uid: typeof entry.uid === "bigint" ? 0n : 0 });
      }
      return entry;
    }) as typeof fs.lstatSync,
    readFileSync: ((path: string, options?: Parameters<typeof fs.readFileSync>[1]) => {
      if (path === `/proc/${process.pid}/stat`) return `${process.pid} (fixture) S ${Array(19).fill("1").join(" ")}`;
      if (path === "/proc/sys/kernel/random/boot_id") return host.bootId;
      return options === undefined ? fs.readFileSync(path) : fs.readFileSync(path, options);
    }) as typeof fs.readFileSync,
  };
});

vi.mock("../../main/managed-child-processes.js", async (original) => ({
  ...await original<typeof import("../../main/managed-child-processes.js")>(),
  assertManagedChildProcessAdmissionOpen: () => {
    if (!host.managedAdmissionOpen) throw new Error("Managed child admission is sealed");
  },
}));

vi.mock("../mxc-holder-lifetime.js", async (original) => ({
  ...await original<typeof import("../mxc-holder-lifetime.js")>(),
  assertMxcHolderLifetimeAdmissionOpen: () => {
    if (!host.holderAdmissionOpen) throw new Error("Holder lifetime admission is sealed");
  },
}));

const shellPrograms = { launcher: "/shell/launcher", helper: "/shell/filter", env: {}, validate: vi.fn() };
const holderPrograms = { launcher: "/holder/launcher", helper: "/holder/filter", env: {}, validate: vi.fn() };

function proveShell(): void {
  setContainerShellSubstrate("linux", { state: "available" });
  setProvenLinuxShellPrograms(shellPrograms);
}

function publishShellRuntime(): void {
  setActiveSandboxCapability({ kind: "os-sandbox", platform: "linux", confidence: "verified", reason: "Runtime ready" });
}

describe.skipIf(HOST_PLATFORM === "win32")("Linux document engine socket filter proof", () => {
  let base: string;
  let runtimeRoot: string;
  let holderRoute: ProvenLinuxHolderRoute;

  beforeAll(() => {
    host.temp = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-filter-sockets-")));
  });
  afterAll(() => {
    rmSync(host.temp, { recursive: true, force: true });
    host.temp = "";
  });

  function selectRoute(route: string): void {
    if (route === "shell") {
      setShellSandboxRequestedAtBoot(true);
      proveShell();
      publishShellRuntime();
    } else {
      setProvenLinuxHolderRoute({ ...holderRoute, offlineProven: true });
      if (route === "online") setPluginWorkerConfinementRequestedAtBoot(true);
      else vi.mocked(isOfflineHolderConfinementActive).mockReturnValue(true);
    }
  }

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-filter-proof-")));
    setProcessPlatform("linux");
    vi.stubEnv("AVE_TEST_SANDBOX_BASE", base);
    runtimeRoot = establishMxcRuntimeRoot();
    const captureFolder = join(runtimeRoot, "bwrap-capture");
    mkdirSync(captureFolder, { mode: 0o700 });
    const helperBytes = "capture helper fixture";
    writeFileSync(join(captureFolder, "bwrap"), helperBytes, { mode: 0o700 });
    const bwrap = join(base, "bwrap");
    writeFileSync(bwrap, "system bwrap fixture", { mode: 0o700 });
    holderRoute = {
      programs: holderPrograms, captureFolder,
      helperSha256: createHash("sha256").update(helperBytes).digest("hex"),
      bwrap: { path: bwrap, identity: measurePosixExecutableIdentity(bwrap) },
    };
    startEgressRelayService({ ask: async () => false });
    vi.mocked(isOfflineHolderConfinementActive).mockReturnValue(false);
  });

  afterEach(async () => {
    await stopEgressRelayService();
    _forgetMxcRuntimeRootForTest(currentMxcRuntimeHost().cacheHome);
    vi.unstubAllEnvs();
    setProcessPlatform(HOST_PLATFORM);
    rmSync(base, { recursive: true, force: true });
    __resetActiveSandboxCapabilityForTest();
    __resetContainerShellSubstrateForTest();
    __resetSandboxRequestedAtBootForTest();
    setLinuxHolderSupport(undefined);
    setProvenLinuxShellPrograms(undefined);
    setProvenLinuxHolderRoute(undefined);
    Object.assign(host, { bootId: "fixture-boot", managedAdmissionOpen: true, holderAdmissionOpen: true });
    vi.resetAllMocks();
  });

  it("accepts the proven shell with extension confinement off", () => {
    setShellSandboxRequestedAtBoot(true);
    proveShell();
    publishShellRuntime();
    expect(isLinuxSocketFilterProven()).toBe(true);
    expect(shellPrograms.validate).toHaveBeenCalledOnce();
    expect(holderPrograms.validate).not.toHaveBeenCalled();
  });

  it("refuses a passing diagnostic shell canary after runtime activation degrades", () => {
    setShellSandboxRequestedAtBoot(true);
    proveShell();
    expect(detectMxcShellCapability()).toBeUndefined();
    expect(isLinuxSocketFilterProven()).toBe(false);
    expect(shellPrograms.validate).not.toHaveBeenCalled();
  });

  it("revalidates the online holder selected for user hooks with extension confinement off", () => {
    setShellSandboxRequestedAtBoot(true);
    proveShell();
    publishShellRuntime();
    setProvenLinuxHolderRoute(holderRoute);
    setLinuxHolderSupport({ state: "available" });
    expect(getHostShellExecutionPlan("default", "hook")).toMatchObject({ mode: "os-sandbox", substrate: "mxc" });
    expect(isLinuxSocketFilterProven()).toBe(true);
    holderPrograms.validate.mockImplementationOnce(() => { throw new Error("Program changed"); });
    expect(isLinuxSocketFilterProven()).toBe(false);
    expect(holderPrograms.validate).toHaveBeenCalledTimes(2);
  });

  it("accepts the proven extension holder with shell confinement off", () => {
    setPluginWorkerConfinementRequestedAtBoot(true);
    setProvenLinuxHolderRoute(holderRoute);
    expect(isLinuxSocketFilterProven()).toBe(true);
    expect(holderPrograms.validate).toHaveBeenCalledOnce();
    expect(shellPrograms.validate).not.toHaveBeenCalled();
  });

  it("refuses a forced online holder until boot activates the extension route", () => {
    setPluginWorkerConfinementRequestedAtBoot(true, true);
    setProvenLinuxHolderRoute(holderRoute);
    setLinuxHolderSupport({ state: "available" });
    expect(isLinuxSocketFilterProven()).toBe(false);
    expect(() => requireLinuxOnlineHolderLaunchReadiness()).toThrow("AVE_PLUGIN_WORKER_CONFINEMENT=1");
    setActiveSandboxCapability(posixContainerOnlyCapability("linux"));
    expect(isLinuxSocketFilterProven()).toBe(true);
    expect(requireLinuxOnlineHolderLaunchReadiness().route).toEqual(holderRoute);
  });

  it("accepts the offline holder with both confinement settings off and no relay", async () => {
    await stopEgressRelayService();
    setProvenLinuxHolderRoute({ ...holderRoute, offlineProven: true });
    vi.mocked(isOfflineHolderConfinementActive).mockReturnValue(true);
    expect(isLinuxSocketFilterProven()).toBe(true);
    expect(holderPrograms.validate).toHaveBeenCalledOnce();
  });

  it.each(["shell", "holder"])("refuses mixed confinement when the %s is the only proven route", (proven) => {
    setShellSandboxRequestedAtBoot(true);
    setPluginWorkerConfinementRequestedAtBoot(true);
    publishShellRuntime();
    if (proven === "shell") proveShell();
    else setProvenLinuxHolderRoute(holderRoute);
    expect(isLinuxSocketFilterProven()).toBe(false);
  });

  it("refuses a passing diagnostic online holder when boot never started the invocation relay", async () => {
    await stopEgressRelayService();
    setPluginWorkerConfinementRequestedAtBoot(true);
    setProvenLinuxHolderRoute(holderRoute);
    setLinuxHolderSupport({ state: "available" });
    await expect(openEgressRelay("diagnostic-holder-invocation")).rejects.toThrow("service is not started");
    expect(isLinuxSocketFilterProven()).toBe(false);
  });

  it("refuses a requested online holder without a relay even when the offline holder is ready", async () => {
    await stopEgressRelayService();
    setProvenLinuxHolderRoute({ ...holderRoute, offlineProven: true });
    vi.mocked(isOfflineHolderConfinementActive).mockReturnValue(true);
    expect(isLinuxSocketFilterProven()).toBe(true);
    setPluginWorkerConfinementRequestedAtBoot(true);
    expect(isLinuxSocketFilterProven()).toBe(false);
  });

  it("refuses the shell if its invocation relay stops after a positive decision", async () => {
    setShellSandboxRequestedAtBoot(true);
    proveShell();
    publishShellRuntime();
    expect(isLinuxSocketFilterProven()).toBe(true);
    await stopEgressRelayService();
    expect(isLinuxSocketFilterProven()).toBe(false);
  });

  it("refuses the shell if its private runtime root moves after a positive decision", () => {
    setShellSandboxRequestedAtBoot(true);
    proveShell();
    publishShellRuntime();
    expect(isLinuxSocketFilterProven()).toBe(true);
    renameSync(runtimeRoot, `${runtimeRoot}-moved`);
    // Linux refuses a vanished root until Ave restarts (owner decision 2026-12-11), never creates it again.
    expect(() => requireMxcContainerStartRoot()).toThrow("was removed while Ave ran; restart Ave");
    expect(isLinuxSocketFilterProven()).toBe(false);
  });

  it.each([
    ["online", "system bwrap"], ["online", "capture helper"],
    ["offline", "system bwrap"], ["offline", "capture helper"],
  ])("refuses the %s holder after its %s changes", (route, program) => {
    if (route === "online") setPluginWorkerConfinementRequestedAtBoot(true);
    else vi.mocked(isOfflineHolderConfinementActive).mockReturnValue(true);
    setProvenLinuxHolderRoute({ ...holderRoute, offlineProven: true });
    expect(isLinuxSocketFilterProven()).toBe(true);
    const path = program === "system bwrap" ? holderRoute.bwrap.path : join(holderRoute.captureFolder, "bwrap");
    writeFileSync(path, "changed");
    expect(isLinuxSocketFilterProven()).toBe(false);
  });

  it("refuses a shell whose boot support has no bound programs", () => {
    setShellSandboxRequestedAtBoot(true);
    publishShellRuntime();
    setContainerShellSubstrate("linux", { state: "available" });
    expect(isLinuxSocketFilterProven()).toBe(false);
  });

  it.each(["online", "offline"])("refuses the %s holder when the private staging parent is opened to other accounts", (route) => {
    selectRoute(route);
    const path = join(runtimeRoot, "staging");
    expect(isLinuxSocketFilterProven()).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(mxcStagingParent()).toBe(path);
    chmodSync(path, 0o755);
    expect(() => mxcStagingParent()).toThrow("open to other accounts");
    expect(isLinuxSocketFilterProven()).toBe(false);
  });

  it.each(["shell", "online", "offline"])("refuses the %s route when the socket namespace is unavailable", (route) => {
    selectRoute(route);
    const [namespace] = linuxPrivateSocketRoots();
    expect(namespace).toBeDefined();
    expect(isLinuxSocketFilterProven()).toBe(true);
    // A previously established name can also be made non-private. Preserve it for the other route cases.
    mkdirSync(namespace, { mode: 0o700, recursive: true });
    chmodSync(namespace, 0o755);
    try {
      expect(() => requireLinuxSocketNamespace()).toThrow("not this account's private directory");
      expect(isLinuxSocketFilterProven()).toBe(false);
    } finally {
      chmodSync(namespace, 0o700);
    }
  });

  it("refuses to allocate online sockets in a replacement namespace while the masking routes remain ready", () => {
    selectRoute("online");
    createLinuxPrivateSockets().remove();
    const [namespace] = linuxPrivateSocketRoots();
    const instant = new Date("2000-01-01T00:00:00Z");
    utimesSync(namespace, instant, instant);
    expect(isLinuxSocketFilterProven()).toBe(true);
    expect(statSync(namespace).mtimeMs).toBe(instant.getTime());
    renameSync(namespace, `${namespace}-held`);
    try {
      const readyWithoutNamespace = isLinuxSocketFilterProven();
      expect(existsSync(namespace)).toBe(false);
      mkdirSync(namespace, { mode: 0o700 });
      expect(() => createLinuxPrivateSockets()).toThrow("socket directory was replaced");
      expect(isLinuxSocketFilterProven()).toBe(false);
      expect(readyWithoutNamespace).toBe(false);
      setPluginWorkerConfinementRequestedAtBoot(false);
      selectRoute("shell");
      expect(isLinuxSocketFilterProven()).toBe(true);
      expect(requireLinuxSocketNamespace()).toBe(namespace);
      selectRoute("offline");
      expect(isLinuxSocketFilterProven()).toBe(true);
      expect(requireLinuxSocketNamespace()).toBe(namespace);
    } finally {
      rmSync(namespace, { recursive: true });
      renameSync(`${namespace}-held`, namespace);
    }
  });

  it.each(["shell", "online", "offline"])("refuses the %s route after managed child admission is sealed", (route) => {
    selectRoute(route);
    expect(isLinuxSocketFilterProven()).toBe(true);
    host.managedAdmissionOpen = false;
    expect(isLinuxSocketFilterProven()).toBe(false);
  });

  it("refuses the online holder after holder lifetime admission is sealed", () => {
    selectRoute("online");
    expect(isLinuxSocketFilterProven()).toBe(true);
    host.holderAdmissionOpen = false;
    expect(isLinuxSocketFilterProven()).toBe(false);
  });

  it("refuses the offline holder without a process identity for staging ownership", () => {
    selectRoute("offline");
    expect(isLinuxSocketFilterProven()).toBe(true);
    host.bootId = "";
    expect(isLinuxSocketFilterProven()).toBe(false);
  });

  it("refuses when no confinement route is in use", () => {
    expect(isLinuxSocketFilterProven()).toBe(false);
    proveShell();
    setProvenLinuxHolderRoute({ ...holderRoute, offlineProven: true });
    expect(isLinuxSocketFilterProven()).toBe(false);
  });

  it.each([["shell", shellPrograms], ["holder", holderPrograms]] as const)(
    "revalidates both programs at each decision and refuses a changed %s filter", (_route, programs) => {
      setShellSandboxRequestedAtBoot(true);
      setPluginWorkerConfinementRequestedAtBoot(true);
      proveShell();
      publishShellRuntime();
      setProvenLinuxHolderRoute(holderRoute);
      expect(isLinuxSocketFilterProven()).toBe(true);
      expect(shellPrograms.validate).toHaveBeenCalledOnce();
      expect(holderPrograms.validate).toHaveBeenCalledOnce();
      programs.validate.mockImplementationOnce(() => { throw new Error("Program changed"); });
      expect(isLinuxSocketFilterProven()).toBe(false);
    },
  );
});
