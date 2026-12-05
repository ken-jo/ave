import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { openEgressRelay, startEgressRelayService, stopEgressRelayService } from "../egress-relay/relay.js";
import { measurePosixExecutableIdentity } from "../holder-admission-darwin.js";
import { _forgetMxcRuntimeRootForTest, currentMxcRuntimeHost, establishMxcRuntimeRoot, requireMxcContainerStartRoot } from "../mxc-runtime-root.js";
import { isOfflineHolderConfinementActive } from "../asrt-sandbox.js";
import { type ProvenLinuxHolderRoute, setProvenLinuxHolderRoute } from "../linux-holder-route.js";
import { _setLinuxShellProgramsForTest, isLinuxSocketFilterProven } from "../mxc-linux.js";
import {
  __resetActiveSandboxCapabilityForTest, __resetContainerShellSubstrateForTest, __resetSandboxRequestedAtBootForTest,
  detectMxcShellCapability, getHostShellExecutionPlan, setActiveSandboxCapability, setContainerShellSubstrate, setLinuxHolderSupport,
  setPluginWorkerConfinementRequestedAtBoot, setShellSandboxRequestedAtBoot,
} from "../sandbox-capability.js";

vi.mock("../asrt-sandbox.js", async (actual) => ({
  ...await actual<typeof import("../asrt-sandbox.js")>(),
  isOfflineHolderConfinementActive: vi.fn(),
}));

const HOST_PLATFORM = process.platform;
const shellPrograms = { launcher: "/shell/launcher", helper: "/shell/filter", env: {}, validate: vi.fn() };
const holderPrograms = { launcher: "/holder/launcher", helper: "/holder/filter", env: {}, validate: vi.fn() };

function proveShell(): void {
  setContainerShellSubstrate("linux", { state: "available" });
  _setLinuxShellProgramsForTest(shellPrograms);
}

function publishShellRuntime(): void {
  setActiveSandboxCapability({ kind: "asrt", platform: "linux", confidence: "verified", reason: "Runtime ready" });
}

describe.skipIf(HOST_PLATFORM === "win32")("Linux document engine socket filter proof", () => {
  let base: string;
  let runtimeRoot: string;
  let holderRoute: ProvenLinuxHolderRoute;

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
    _setLinuxShellProgramsForTest(undefined);
    setProvenLinuxHolderRoute(undefined);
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
    expect(getHostShellExecutionPlan("default", "hook")).toMatchObject({ mode: "asrt", substrate: "mxc" });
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
    expect(() => requireMxcContainerStartRoot()).toThrow("no longer there");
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

it.each([
  ["requireLinuxShellLaunchReadiness", "../../tools/mxc-posix-shell-launch.ts", "prepareMxcPosixShellLaunch", "mkdtemp"],
  ["requireLinuxOnlineHolderLaunchReadiness", "../confined-child.ts", "spawnMxcConfinedChild", "createLinuxHolderStaging"],
  ["requireLinuxOnlineHolderLaunchReadiness", "../../sandbox/wrap-bundled-command.ts", "createHolderStaging", "mxcStagingParent"],
  ["requireLinuxOfflineHolderLaunchReadiness", "../../sandbox/wrap-bundled-command.ts", "spawnLinuxOfflineHolder", "createMxcRunStaging"],
])("shares %s with %s before staging", (check, file, entry, staging) => {
  const gate = readFileSync(new URL("../mxc-linux.ts", import.meta.url), "utf8")
    .split("export function isLinuxSocketFilterProven")[1]?.split("\nexport ")[0];
  const launcher = readFileSync(new URL(file, import.meta.url), "utf8")
    .split(`function ${entry}(`)[1]?.split("\n}")[0];
  expect(gate).toContain(`${check}(`);
  expect(launcher?.split(`${staging}(`)[0]).toContain(`${check}(`);
});
