vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

/** Check each Windows substrate combination and the boot outcome reported to Settings. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type BetterSqlite3 from "better-sqlite3";
import { afterQueuedCallbacks, deferred } from "../../__tests__/support/deferred.js";
import { readMxcRawIpProbeScript } from "../../__tests__/support/mxc-raw-ip-probe.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { MxcCapabilityUnavailableError, MxcImagePathUnverifiedError } from "../../permissions/mxc-extension-errors.js";
import { t } from "../../i18n/index.js";
import { createBootHostFixture, createDesktopHostFixture } from "../../__tests__/support/host-runtime.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import {
  createSandboxBootHarness,
  type SandboxBootHarness,
} from "../../__tests__/support/sandbox-boot-context.js";

// This file's private sandbox root, unique per process so concurrent vitest runs never remove each other's.
const SANDBOX_ROOT_NAME = vi.hoisted(() => `ave-sandbox-init-windows-mxc-sandbox-${process.pid}-${Math.random().toString(16).slice(2)}`);
const POWERSHELL = vi.hoisted(() => ({
  executable: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  roots: ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0"],
}));
const h = vi.hoisted(() => ({
  token: vi.fn(),
  initialize: vi.fn(),
  checkDeps: vi.fn(),
  offlineConfinement: vi.fn(),
  requireLauncher: vi.fn(),
  verifyLauncher: vi.fn(),
  runtimeActive: vi.fn(),
  detectMxc: vi.fn(),
  startProbe: vi.fn(),
  parserProbe: vi.fn(),
  resolvePowerShell: vi.fn(() => null),
  provenPowerShell: vi.fn(),
  proofState: vi.fn(),
  endProof: vi.fn(),
  adoptProof: vi.fn(() => true),
  assertHolderRuntime: vi.fn(),
  assertLauncherPin: vi.fn(),
  proveRoot: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  homesCalls: [] as string[],
  establishHomes: undefined as (() => string) | undefined,
  establishHomesError: undefined as Error | undefined,
  homesParentError: undefined as Error | undefined,
}));

vi.mock("../../permissions/mxc-runtime-root.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../permissions/mxc-runtime-root.js")>();
  return {
    ...actual,
    proveWindowsMxcRuntimeRoot: (required: boolean) => h.proveRoot.getMockImplementation() === undefined
      ? actual.proveWindowsMxcRuntimeRoot(required) : h.proveRoot(required),
    initializeWindowsSandboxHomes: () => {
      h.homesCalls.push("establish");
      if (h.establishHomesError !== undefined) throw h.establishHomesError;
      return h.establishHomes?.() ?? "C:/example/ave-runtime/homes";
    },
    mxcSandboxHomesParent: () => {
      h.homesCalls.push("parent");
      if (h.homesParentError !== undefined) throw h.homesParentError;
      return "C:/example/ave-runtime/homes";
    },
  };
});

vi.mock("electron", () => ({
  app: { getPath: vi.fn(() => "/tmp/ave-sandbox-init-windows-test") },
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => { h.handlers.set(channel, fn); }) },
}));

vi.mock("../../lib/logger.js", () => ({
  createLogger: vi.fn(() => h.logger),
}));

vi.mock("../dev-flags.js", async (original) => ({
  ...await original<typeof import("../dev-flags.js")>(),
  isPackagedElectronProcess: () => true,
}));

vi.mock("../../permissions/mxc-windows.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../permissions/mxc-windows.js")>(),
  detectHostMxcPrerequisites: h.detectMxc,
  probeHostMxcPowerShellStart: h.startProbe,
  probeHostMxcStartWithoutProxy: h.parserProbe,
  getHostWxcExecIdentity: h.requireLauncher,
  assertHostWxcExecPin: h.assertLauncherPin,
  resolveHostWxcExecPath: h.verifyLauncher,
}));

vi.mock("../../permissions/mxc-extension-process.js", () => ({ assertMxcHolderRuntime: h.assertHolderRuntime }));
vi.mock("../../shared/powershell-executable.js", async (original) => ({
  ...await original<typeof import("../../shared/powershell-executable.js")>(),
  resolveTrustedPowerShellExecutable: h.resolvePowerShell,
  trustedWindowsPowerShellInstallation: () => POWERSHELL,
}));

vi.mock("../../permissions/rules/windows-installation-proof-client.js", async (original) => ({
  ...await original<typeof import("../../permissions/rules/windows-installation-proof-client.js")>(),
  provenWindowsInstallation: h.provenPowerShell,
  windowsInstallationProofState: h.proofState,
  endWindowsInstallationProof: h.endProof,
}));
vi.mock("../../shared/verified-executable.js", async (original) => ({
  ...await original<typeof import("../../shared/verified-executable.js")>(),
  adoptWindowsInstallationProof: h.adoptProof,
}));
vi.mock("../../permissions/os-sandbox.js", async () => {
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { mkdirSync } = await import("node:fs");
  const roots = join(tmpdir(), SANDBOX_ROOT_NAME);
  return {
    appOwnedSandboxTempRoot: () => join(roots, "tmp"),
    isOsSandboxActive: h.runtimeActive,
    isWindowsBackgroundConfinementRuntimeActive: h.runtimeActive,
    isOfflineProcessConfinementActive: h.offlineConfinement,
    getWindowsConfinementRoute: () => [h.runtimeActive(), h.offlineConfinement()],
    getWindowsAccountConfinementHelperIdentity: () => undefined,
    appOwnedSandboxHomeRoot: () => join(roots, "home"),
    sandboxTempPrincipalDirsInUse: () => new Set<string>(),
    ensureSandboxPrivateRoot: (root: string) => {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      return root;
    },
    useAppOwnedSandboxTempRoot: () => "/tmp/ave-test-sandbox-tmp",
    initializeOsSandbox: h.initialize,
    subscribeSandboxViolations: async () => () => {},
    checkSandboxDependencies: h.checkDeps,
    isLinuxSandboxRuntimeProbeError: () => false,
    isMacSandboxRuntimeProbeError: () => false,
    closeAllEgressConnections: () => 0,
  };
});

vi.mock("../../main/windows-process-token.js", () => ({ windowsTokenInformation: () => h.token }));
import { stdioRoute } from "../../mcp/stdio-route.js";
import { initSandboxGate, startContainedPowerShellCheck } from "../steps/sandbox-init.js";
import { adoptOfferedWindowsInstallation, offerWindowsInstallationAdoption } from "../../shared/verified-executable.js";
import { isMxcExtensionBackendSelected } from "../../sandbox/wrap-bundled-command.js";
import { HOST_CONTAINER_ABSENCE_PROBE } from "../../__tests__/support/mxc-probe-report.js";
import { DEFAULT_SETTINGS } from "../../data/settings-defaults.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { createMemoryMapRuntime } from "../../ipc/domains/memory-map-runtime-win32.js";
import { createWindowsSessionSearchReader } from "../../ipc/domains/sessions-search-win32.js";
import { rendererSettingsSnapshot } from "../../ipc/domains/settings.js";
import type { IpcDeps } from "../../ipc/types.js";
import { assertLocalEmbeddingRuntime } from "../../main/memory-map/local-runtime-win32.js";
import { SessionRepository } from "../../memory/session-repository.js";
import { WindowsSessionRepository } from "../../memory/session-repository-win32.js";
import { SessionSearchIndex } from "../../memory/session-search-index.js";
import { detectMxcPrerequisites, pinnedWxcExecSha256 } from "../../permissions/mxc-windows.js";
import { refreshWindowsBackgroundAdmission, sessionSearchIndexPolicySource } from "../../permissions/windows-background-features.js";
import { invalidateWindowsBackendEvidence, joinWindowsBootProbe, parserStartsWithoutProxy } from "../../permissions/windows-confinement-evidence.js";
import { decidePermission } from "../../permissions/decision-pipeline.js";
import {
  __resetExtensionStartsForTest, deferExtensionStart, grantInstalledStart, setExtensionStartAsker, settlePendingExtensionStarts, type ExtensionStartAsker,
} from "../../permissions/extension-start-consent.js";
import { MxcNativeEntryRequiredError } from "../../permissions/mxc-extension-errors.js";
import { requiresUnsandboxedShellAsk } from "../../permissions/host-shell-execution-plan.js";
import { ObligationRefusedError, setWindowsDenyUnenforceableAtBoot, windowsDenyUnenforceableAtBoot } from "../../permissions/admitted-obligation.js";
import { assertAveHomePrivacyForConfinement, aveHome, getAveHomePrivacyFailure, isAveHomeConfigurationRefused, setAveHomePrivacyAtBoot, _resetAveHomePrivacyForTest } from "../../shared/ave-home.js";
import { windowsPathKindHelperUnavailable } from "../../main/windows-paths/path-kind-launcher.js";
import {
  __resetActiveSandboxCapabilityForTest,
  __resetSandboxBootOutcomeForTest,
  __resetSandboxRequestedAtBootForTest,
  __resetWindowsSandboxSubstrateForTest,
  __resetSandboxHomesUnavailableForTest,
  getSandboxHomesUnavailable,
  detectPluginWorkerSandboxCapability,
  detectSandboxCapability,
  detectShellSandboxCapability,
  getHostShellExecutionPlan,
  isWindowsShellRoutePending,
  waitForShellRouteSettled,
  getSandboxBootOutcome,
  getSandboxGeneration,
  getWindowsHolderBackendPlan,
  getWindowsMxcShellEgressMeasurement,
  getWindowsSandboxSubstrate,
  markMcpServerWrapped,
  markSandboxGatePendingAtBoot,
  markSandboxHomesUnavailable,
  onSandboxStatusChanged,
  setShellSandboxRequestedAtBoot,
  setSandboxStatusChangeListener,
  unmarkMcpServerWrapped,
} from "../../permissions/sandbox-capability.js";
import { metadataIfReadable } from "../../memory/session-metadata-read.js";

const ORIGINAL_PLATFORM = process.platform;
// Boot-path checks precede the shell start probe.
const MXC_OK = { state: "available", windowsBuild: "10.0.26300.9711" };
const MXC_OLD = { state: "unavailable", reason: "container-unavailable", windowsBuild: "10.0.22631.4317", detail: "no container API" };
const NO_CONTAINER = { ...MXC_OLD, baseContainerApiPresent: false, containerBackendAbsent: true };

let harness: SandboxBootHarness;

withSourceHostResources();

beforeAll(() => {
  // Cache the host's native binding before the boot cases impersonate win32.
  const Database = createRequire(import.meta.url)("better-sqlite3") as typeof BetterSqlite3;
  new Database(":memory:").close();
});

beforeEach(() => {
  harness = createSandboxBootHarness();
  setProcessPlatform("win32");
  __resetActiveSandboxCapabilityForTest();
  __resetSandboxRequestedAtBootForTest();
  __resetSandboxBootOutcomeForTest();
  __resetWindowsSandboxSubstrateForTest();
  __resetSandboxHomesUnavailableForTest();
  h.initialize.mockReset();
  h.token.mockReset().mockImplementation((_handle, _kind, _value, _size, length: Buffer) => {
    length.writeUInt32LE(4);
    return 1;
  });
  h.initialize.mockImplementation(async () => {
    h.runtimeActive.mockReturnValue(true);
    return { isCurrent: h.runtimeActive };
  });
  h.offlineConfinement.mockReset().mockReturnValue(false);
  h.requireLauncher.mockReset().mockReturnValue("C:/example/resources/wxc-exec.exe");
  h.assertLauncherPin.mockReset();
  h.proveRoot.mockReset();
  h.verifyLauncher.mockReset().mockImplementation(async () => h.requireLauncher());
  h.runtimeActive.mockReset().mockReturnValue(false);
  h.checkDeps.mockReset();
  h.detectMxc.mockReset().mockResolvedValue(MXC_OLD);
  h.startProbe.mockReset();
  h.parserProbe.mockReset().mockResolvedValue({ state: "available", windowsBuild: "10.0.26300.9711" });
  h.provenPowerShell.mockReset().mockResolvedValue(null);
  h.proofState.mockReset().mockReturnValue(undefined);
  h.endProof.mockReset();
  h.adoptProof.mockReset().mockReturnValue(true);
  h.startProbe.mockResolvedValue({ state: "available", windowsBuild: "10.0.26300.9711" });
  h.assertHolderRuntime.mockReset().mockImplementation(() => { throw new MxcCapabilityUnavailableError("Holder assets unavailable"); });
  h.homesCalls.length = 0;
  h.establishHomes = undefined;
  h.establishHomesError = undefined;
  h.homesParentError = undefined;
  vi.stubEnv("AVE_SANDBOX_ENABLED", "");
  vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "");
});

// The mocked os-sandbox above makes this file's private sandbox roots here; the file owns removing them.
afterAll(() => rmSync(join(tmpdir(), SANDBOX_ROOT_NAME), { recursive: true, force: true }));

afterEach(() => {
  setSandboxStatusChangeListener(undefined);
  _resetAveHomePrivacyForTest();
  vi.unstubAllEnvs();
  __resetActiveSandboxCapabilityForTest();
  __resetSandboxRequestedAtBootForTest();
  __resetSandboxBootOutcomeForTest();
  __resetWindowsSandboxSubstrateForTest();
  setProcessPlatform(ORIGINAL_PLATFORM);
  vi.clearAllMocks();
});

it.each([
  { category: "read-back-failed", remedy: "Each extension start asks for approval until the folder is fixed.", refusal: "Fix the folder permissions and restart Ave." },
  { category: "helper-unavailable", remedy: "Extensions stay blocked until a restart; if it persists, reinstall Ave.", refusal: "Restart Ave; if it persists, reinstall Ave." },
] as const)("degrades before initializing the extension backend when private-directory protection fails ($category)", async ({ category, remedy, refusal }) => {
  const path = "D:/private-state/secrets";
  setAveHomePrivacyAtBoot({ enforcement: "none", home: "D:/private-state", failedPath: path, category, reason: "read-back failed" });
  h.detectMxc.mockResolvedValue(MXC_OK);
  h.initialize.mockImplementation(async (settings) => {
    if (settings.windows?.externalConfinement !== true) assertAveHomePrivacyForConfinement();
  });

  const context = harness.context(true, true);
  await initSandboxGate(context);

  if (category === "helper-unavailable") {
    expect(h.initialize).not.toHaveBeenCalled();
    expect(getSandboxBootOutcome()).toMatchObject({ action: "degrade", reason: "degrade-ave-home-privacy-failed", causes: ["ave-home-privacy-failed"] });
    expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining("isolation is OFF"), category, path, remedy);
  } else {
    expect(h.initialize.mock.calls[0]?.[0]).toMatchObject({ windows: { externalConfinement: true } });
  }
  expect(detectPluginWorkerSandboxCapability().kind).toBe("none");
  expect(() => assertAveHomePrivacyForConfinement()).toThrow(refusal);
  await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ extensions: "none" }));
});

it.each([
  { label: "verified container shell", mxc: MXC_OK, containerStarted: true },
  { label: "inconclusive container", mxc: MXC_OLD, inactive: true },
  { label: "degraded after relay initialization fails", mxc: MXC_OLD, initFailure: "startup", inactive: true },
  { label: "still checking", mxc: MXC_OK, inactive: true },
  { label: "confirmed absent", mxc: NO_CONTAINER, absent: true },
])("defers boot and reconciliation indexing with stored false until the backend is $label", async ({ mxc, absent, inactive, containerStarted, initFailure }) => {
  const dir = mkdtempSync(join(tmpdir(), "ave-boot-session-index-"));
  const mainDir = join(dir, "main");
  const isolatedDir = join(dir, "isolated");
  const mainIndex = join(mainDir, "search", "index.db");
  const isolatedIndex = join(isolatedDir, "search", "index.db");
  const searchIndexPolicy = sessionSearchIndexPolicySource(() => false);
  const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
  const root = "C:/example/workspace";
  try {
    const mainSeed = new SessionRepository({ aveDir: mainDir });
    await mainSeed.saveSession(sessionId, [{ role: "user", content: "boot evidence" }]);
    mainSeed.closeSearchIndex();
    const isolatedSeed = new SessionRepository({ aveDir: isolatedDir });
    await isolatedSeed.saveSession(sessionId, [{ role: "user", content: "detachment evidence" }]);
    await isolatedSeed.saveSessionMetadata(sessionId, { sessionKind: "main", projectRoot: root, title: "Session" });
    isolatedSeed.closeSearchIndex();
    const main = new WindowsSessionRepository({ aveDir: mainDir, ...searchIndexPolicy });
    const isolated = new WindowsSessionRepository({ aveDir: isolatedDir, ...searchIndexPolicy });
    const originalMainIndex = readFileSync(mainIndex);
    const originalIsolatedIndex = readFileSync(isolatedIndex);
    const openIndex = vi.spyOn(SessionSearchIndex.prototype, "open");
    const rebuildIndex = vi.spyOn(SessionSearchIndex.prototype, "writeRebuiltSessions");
    const updateIndex = vi.spyOn(SessionSearchIndex.prototype, "upsertSession");
    const discardIndex = vi.spyOn(SessionSearchIndex.prototype, "discard");
    try {
      markSandboxGatePendingAtBoot();
      await main.verifyOrRebuildSearchIndex();
      await expect(isolated.detachSessionsFromProject(root)).resolves.toBe(1);
      await isolated.searchIndexIdle();
      expect.soft(existsSync(mainIndex)).toBe(true);
      expect.soft(existsSync(isolatedIndex)).toBe(true);
      expect.soft(openIndex).not.toHaveBeenCalled();

      setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
      h.detectMxc.mockResolvedValue(mxc);
      if (initFailure === "startup") h.initialize.mockRejectedValueOnce(new Error("relay initialization failed"));
      // The switch follows a real Git Bash check, which takes as long as the machine needs.
      const inContainer = deferred<void>();
      const unsubscribe = onSandboxStatusChanged(() => { if (getWindowsSandboxSubstrate()?.shells === "mxc") inContainer.resolve(); });
      onTestFinished(unsubscribe);
      await initSandboxGate(harness.context(Boolean(containerStarted || initFailure), false));
      if (containerStarted) await inContainer.promise;
      if (initFailure) {
        expect(h.initialize).toHaveBeenCalledOnce();
        expect(getSandboxBootOutcome()).toMatchObject({ action: "degrade", reason: "degrade-windows-init-failed" });
        expect(getWindowsSandboxSubstrate()).toMatchObject({
          shells: "none", extensions: "none",
        });
      }
      await main.verifyOrRebuildSearchIndex();
      await isolated.verifyOrRebuildSearchIndex();
      expect(existsSync(mainIndex)).toBe(!absent);
      expect(existsSync(isolatedIndex)).toBe(!absent);
      if (inactive) {
        await main.saveSession(sessionId, [{ role: "user", content: "deferred indexing update" }]);
        await main.searchIndexIdle();
        expect.soft((await refreshWindowsBackgroundAdmission()).searchIndexPolicy(false)).toBe("inactive");
        expect.soft(readFileSync(mainIndex).equals(originalMainIndex)).toBe(true);
        expect.soft(readFileSync(isolatedIndex).equals(originalIsolatedIndex)).toBe(true);
        expect.soft(rebuildIndex).not.toHaveBeenCalled();
        expect.soft(updateIndex).not.toHaveBeenCalled();
        expect.soft(discardIndex).not.toHaveBeenCalled();
      }
      if (absent || inactive) {
        const unanswered = { unanswered: absent ? "off" : "unavailable" };
        expect.soft(await main.searchSessionsWithCurrentPolicy("boot evidence")).toEqual(unanswered);
        expect.soft(await isolated.searchSessionsWithCurrentPolicy("detachment evidence")).toEqual(unanswered);
        expect(openIndex).not.toHaveBeenCalled();
      } else {
        expect(await main.searchSessionsWithCurrentPolicy("boot evidence")).toHaveLength(1);
        expect(await isolated.searchSessionsWithCurrentPolicy("detachment evidence", { projectRoot: root })).toHaveLength(0);
        expect(await isolated.searchSessionsWithCurrentPolicy("detachment evidence")).toHaveLength(1);
      }
      expect(metadataIfReadable(isolated.readSessionMetadataStrict(sessionId))?.projectRoot).toBeUndefined();
    } finally {
      openIndex.mockRestore();
      rebuildIndex.mockRestore();
      updateIndex.mockRestore();
      discardIndex.mockRestore();
      main.closeSearchIndex();
      isolated.closeSearchIndex();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  { label: "published HOME refusal", revoke: () => markSandboxHomesUnavailable() },
  { label: "HOME parent identity loss", revoke: () => { h.homesParentError = new Error("HOME parent changed identity"); } },
  { label: "withdrawn shell route", revoke: () => setShellSandboxRequestedAtBoot(false) },
  { label: "stopped proxy runtime", revoke: () => h.runtimeActive.mockReturnValue(false) },
  { label: "container launcher loss", preservesRoute: true, revoke: () => h.requireLauncher.mockImplementation(() => { throw new Error("launcher missing"); }) },
  { label: "container native startup loss", preservesRoute: true,
    revoke: () => h.startProbe.mockResolvedValue({ state: "unavailable", reason: "powershell-start-failed", windowsBuild: "10.0.26300.9711" }) },
  { label: "container start that cannot be attempted", preservesRoute: true, revoke: () => h.startProbe.mockRejectedValue(new Error("start failed")) },
  { label: "loss signal before final admission", preservesRoute: true,
    revoke: () => h.startProbe.mockImplementation(async () => { invalidateWindowsBackendEvidence(); return MXC_OK; }) },
])("preserves the host index after live confinement loses health: $label", async ({ revoke, preservesRoute }) => {
  const dir = mkdtempSync(join(tmpdir(), "ave-boot-session-index-"));
  const indexPath = join(dir, "search", "index.db");
  const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
  const projectRoot = "C:/example/workspace";
  const repository = new WindowsSessionRepository({ aveDir: dir, ...sessionSearchIndexPolicySource(() => false) });
  try {
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
    h.detectMxc.mockResolvedValue(MXC_OK);
    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()?.shells).toBe("mxc"));
    expect(getHostShellExecutionPlan()).toMatchObject({ substrate: "mxc", sandboxed: true });
    const publishedSubstrate = getWindowsSandboxSubstrate();
    await repository.saveSession(sessionId, [{ role: "user", content: "indexed before refusal" }]);
    await repository.saveSessionMetadata(sessionId, { projectRoot });
    expect(await repository.searchSessionsWithCurrentPolicy("indexed before refusal", { projectRoot })).toHaveLength(1);
    const originalIndex = readFileSync(indexPath);

    revoke();
    const openIndex = vi.spyOn(SessionSearchIndex.prototype, "open");
    const rebuildIndex = vi.spyOn(SessionSearchIndex.prototype, "writeRebuiltSessions");
    const updateIndex = vi.spyOn(SessionSearchIndex.prototype, "upsertSession");
    const deleteRow = vi.spyOn(SessionSearchIndex.prototype, "deleteSession");
    const discardIndex = vi.spyOn(SessionSearchIndex.prototype, "discard");
    try {
      await repository.verifyOrRebuildSearchIndex();
      expect.soft(await repository.searchSessionsWithCurrentPolicy("indexed before refusal")).toEqual({ unanswered: "unavailable" });
      await repository.saveSession(sessionId, [{ role: "user", content: "changed after refusal" }]);
      await repository.saveSessionMetadata(sessionId, { projectRoot, title: "Changed title" });
      await expect(repository.detachSessionsFromProject(projectRoot)).resolves.toBe(1);
      await repository.deleteSession(sessionId);
      await repository.searchIndexIdle();
      expect.soft((await refreshWindowsBackgroundAdmission()).searchIndexPolicy(false)).toBe("inactive");
      expect.soft(openIndex).toHaveBeenCalledTimes(0);
      expect.soft(rebuildIndex).toHaveBeenCalledTimes(0);
      expect.soft(updateIndex).toHaveBeenCalledTimes(0);
      expect.soft(deleteRow).toHaveBeenCalledTimes(0);
      expect.soft(discardIndex).toHaveBeenCalledTimes(0);
      if (preservesRoute) {
        expect.soft(getWindowsSandboxSubstrate()).toBe(publishedSubstrate);
        expect.soft(getSandboxHomesUnavailable()).toBe(false);
        expect.soft(h.runtimeActive()).toBe(true);
        expect.soft(getHostShellExecutionPlan()).toMatchObject({ substrate: "mxc", sandboxed: true });
      }
      expect(readFileSync(indexPath).equals(originalIndex)).toBe(true);
    } finally {
      openIndex.mockRestore();
      rebuildIndex.mockRestore();
      updateIndex.mockRestore();
      deleteRow.mockRestore();
      discardIndex.mockRestore();
    }
  } finally {
    repository.closeSearchIndex();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("reuses a successful start only for interactive reads of a current index", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ave-interactive-search-"));
  const id = "aaaaaaaa-1111-2222-3333-444444444444";
  const source = sessionSearchIndexPolicySource(() => true);
  const repository = new WindowsSessionRepository({ aveDir: dir, ...source });
  let verifyReply: (() => void) | undefined;
  const search = () => repository.searchSessionsWithCurrentPolicy("needle", {}, check => { verifyReply = check; },
    new AbortController().signal, undefined, () => true);
  try {
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
    h.detectMxc.mockResolvedValue(MXC_OK);
    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()?.shells).toBe("mxc"));
    await repository.saveSession(id, [{ role: "user", content: "needle" }]);
    await repository.searchIndexIdle();
    invalidateWindowsBackendEvidence();
    h.startProbe.mockClear();
    expect(await search()).toHaveLength(1);
    expect(await search()).toHaveLength(1);
    expect(h.startProbe).toHaveBeenCalledOnce();
    expect(verifyReply).not.toThrow();

    setShellSandboxRequestedAtBoot(false);
    setShellSandboxRequestedAtBoot(true);
    expect(verifyReply).toThrow("Session search authorization changed");
    h.startProbe.mockRejectedValueOnce(new Error("start refused"));
    expect(await search()).toEqual({ unanswered: "unavailable" });
    expect(await search()).toHaveLength(1);
    expect(h.startProbe).toHaveBeenCalledTimes(3);
    // Reject the same untrusted launcher on reuse and during fresh admission.
    const previous = verifyReply;
    const refused = new Error("launcher no longer trusted");
    h.verifyLauncher.mockRejectedValueOnce(refused).mockRejectedValueOnce(refused);
    expect(await search()).toEqual({ unanswered: "unavailable" });
    expect(previous).toThrow("Session search authorization changed");
    expect(await search()).toHaveLength(1);
    expect(h.startProbe).toHaveBeenCalledTimes(4);

    await repository.searchSessionsWithCurrentPolicy("needle");
    expect(h.startProbe).toHaveBeenCalledTimes(5);
    await repository.saveSession(id, [{ role: "user", content: "replaced" }], "before-journal");
    expect(await search()).toEqual([]);
    expect(h.startProbe).toHaveBeenCalledTimes(6);
    h.homesParentError = new Error("HOME parent changed identity");
    expect(await search()).toEqual({ unanswered: "unavailable" });
  } finally {
    repository.closeSearchIndex();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("does not transfer an interactive proof across a replacement, a revoked check or a reopened repository", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ave-search-lifetime-"));
  const open = () => new WindowsSessionRepository({ aveDir: dir, ...sessionSearchIndexPolicySource(() => true) });
  let repository = open();
  const search = () => repository.searchSessionsWithCurrentPolicy("needle", {}, undefined, new AbortController().signal, undefined, () => true);
  try {
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
    h.detectMxc.mockResolvedValue(MXC_OK);
    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()?.shells).toBe("mxc"));
    await repository.saveSession("aaaaaaaa-1111-2222-3333-444444444444", [{ role: "user", content: "needle" }]);
    await repository.searchIndexIdle();
    expect(await search()).toHaveLength(1);
    h.startProbe.mockClear();
    const checking = deferred<string>();
    h.verifyLauncher.mockReturnValueOnce(checking.promise);
    const pending = search();
    invalidateWindowsBackendEvidence();
    checking.resolve("C:/example/resources/wxc-exec.exe");
    expect(await pending).toHaveLength(1);
    expect(h.startProbe).toHaveBeenCalledOnce();
    expect(await search()).toHaveLength(1);
    h.requireLauncher.mockReturnValue("new launcher identity");
    expect(await search()).toHaveLength(1);
    expect(h.startProbe).toHaveBeenCalledTimes(2);

    repository.closeSearchIndex();
    repository = open();
    h.startProbe.mockResolvedValueOnce({ state: "unavailable", reason: "powershell-start-failed" });
    expect(await search()).toEqual({ unanswered: "unavailable" });
    expect(await search()).toHaveLength(1);
    expect(await search()).toHaveLength(1);
    expect(h.startProbe).toHaveBeenCalledTimes(4);
  } finally {
    repository.closeSearchIndex();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["pending", "settled", "revoked", "failed", "settled failure"] as const)(
  "two real admissions share only an unfinished start from the same route (%s)", async phase => {
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
    h.detectMxc.mockResolvedValue(MXC_OK);
    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()?.shells).toBe("mxc"));
    const existing = await refreshWindowsBackgroundAdmission();
    expect(existing.isBackendOperational("container")).toBe(true);
    const answer = deferred<object>();
    h.startProbe.mockClear().mockReturnValueOnce(answer.promise).mockResolvedValue(MXC_OK);
    const first = refreshWindowsBackgroundAdmission();
    await vi.waitFor(() => expect(h.startProbe).toHaveBeenCalledOnce());
    expect(existing.isBackendOperational("container")).toBe(false);
    if (phase === "settled" || phase === "settled failure") {
      answer.resolve(phase === "settled" ? MXC_OK : { state: "unavailable", reason: "powershell-start-failed" });
      expect((await first).isBackendOperational("container")).toBe(phase === "settled");
    }
    if (phase === "revoked") invalidateWindowsBackendEvidence();
    const pending = refreshWindowsBackgroundAdmission();
    answer.resolve(phase === "failed" ? { state: "unavailable", reason: "powershell-start-failed" } : MXC_OK);
    expect((await pending).isBackendOperational("container")).toBe(phase !== "failed");
    expect((await first).isBackendOperational("container")).toBe(phase === "pending");
    expect(h.startProbe).toHaveBeenCalledTimes(phase === "pending" || phase === "failed" ? 1 : 2);
    h.startProbe.mockClear();
    expect((await refreshWindowsBackgroundAdmission()).isBackendOperational("container")).toBe(true);
    expect(h.startProbe).toHaveBeenCalledOnce();
  },
);

it.each(["route withdrawal", "launcher identity replacement", "launcher verification failure"] as const)(
  "refuses a container receipt after %s with the same boot record", async loss => {
    try {
      setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
      h.detectMxc.mockResolvedValue(MXC_OK);
      await initSandboxGate(harness.context(true, false));
      await vi.waitFor(() => expect(getWindowsSandboxSubstrate()?.shells).toBe("mxc"));
      const published = getWindowsSandboxSubstrate();
      const answer = deferred<object>();
      h.startProbe.mockClear().mockReturnValue(answer.promise);
      if (loss === "launcher verification failure") h.verifyLauncher.mockRejectedValueOnce(new Error("launcher failed verification"));
      const pending = refreshWindowsBackgroundAdmission();
      if (loss !== "launcher verification failure") await vi.waitFor(() => expect(h.startProbe).toHaveBeenCalledOnce());
      if (loss === "route withdrawal") {
        setShellSandboxRequestedAtBoot(false);
        setShellSandboxRequestedAtBoot(true);
      }
      answer.resolve(MXC_OK);
      const admission = await pending;
      if (loss === "launcher identity replacement") h.requireLauncher.mockReturnValue("replaced launcher identity");
      expect(getWindowsSandboxSubstrate()).toBe(published);
      expect(admission.searchIndexPolicy(true)).toBe("inactive");
    } finally {
    }
  },
);

it.each(["failed", "refused"] as const)("keeps progress and other reads responsive while a native answer is delayed, and indexes nothing once it has %s", async (outcome) => {
  const dir = mkdtempSync(join(tmpdir(), "ave-boot-session-index-"));
  const indexPath = join(dir, "search", "index.db");
  const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
  const repository = new WindowsSessionRepository({ aveDir: dir, ...sessionSearchIndexPolicySource(() => undefined) });
  try {
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
    h.detectMxc.mockResolvedValue(MXC_OK);
    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()?.shells).toBe("mxc"));
    await repository.saveSession(sessionId, [{ role: "user", content: "indexed before the delay" }]);
    expect(await repository.searchSessionsWithCurrentPolicy("indexed before the delay")).toHaveLength(1);
    const originalIndex = readFileSync(indexPath);

    const answer = deferred<object>();
    h.startProbe.mockClear().mockReturnValue(answer.promise);
    const openIndex = vi.spyOn(SessionSearchIndex.prototype, "open");
    const updateIndex = vi.spyOn(SessionSearchIndex.prototype, "upsertSession");
    const discardIndex = vi.spyOn(SessionSearchIndex.prototype, "discard");
    try {
      const verify = repository.verifyOrRebuildSearchIndex();
      await repository.saveSession(sessionId, [{ role: "user", content: "changed during the delay" }]);
      await repository.saveSessionMetadata(sessionId, { title: "Saved during the delay" });
      const search = repository.searchSessionsWithCurrentPolicy("indexed before the delay");
      await expect(repository.appendSessionProgress(sessionId, [
        { role: "user", content: "changed during the delay" }, { role: "assistant", content: "progress during the delay" },
      ])).resolves.toEqual(expect.any(String));
      await afterQueuedCallbacks();
      expect(repository.loadSession(sessionId)).toHaveLength(2);
      expect(repository.listSessions()).toHaveLength(1);
      expect(repository.searchSessions("indexed before the delay")).toEqual([]);
      // Both settings channels answer from the boot record of a present backend: no native query, no wait.
      const settingsService = {
        getAll: () => DEFAULT_SETTINGS,
        get: (key: keyof typeof DEFAULT_SETTINGS) => DEFAULT_SETTINGS[key],
        hasStoredSecret: async () => false,
      };
      const memoryMap = createMemoryMapRuntime({ settingsService, providerFetch: () => vi.fn() } as unknown as IpcDeps, vi.fn());
      const inventories = h.detectMxc.mock.calls.length + h.checkDeps.mock.calls.length;
      expect((await rendererSettingsSnapshot(settingsService as unknown as IpcDeps["settingsService"])).features ?? {})
        .not.toHaveProperty("sessionIndexingWithoutContainment");
      expect(await memoryMap.settingsGet()).not.toHaveProperty("localInferenceWithoutSandbox");
      expect(h.detectMxc.mock.calls.length + h.checkDeps.mock.calls.length).toBe(inventories);
      expect(h.startProbe).toHaveBeenCalledOnce();
      expect(openIndex).toHaveBeenCalledTimes(0);

      answer.resolve(outcome === "failed" ? Promise.reject(new Error("native answer failed"))
        : { state: "unavailable", reason: "powershell-start-failed", windowsBuild: "10.0.26300.9711" });
      await verify;
      expect(await search).toEqual({ unanswered: "unavailable" });
      expect(openIndex).toHaveBeenCalledTimes(0);
      expect(updateIndex).toHaveBeenCalledTimes(0);
      expect(discardIndex).toHaveBeenCalledTimes(0);
      expect(readFileSync(indexPath).equals(originalIndex)).toBe(true);
    } finally {
      openIndex.mockRestore();
      updateIndex.mockRestore();
      discardIndex.mockRestore();
    }
  } finally {
    repository.closeSearchIndex();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("refuses index work still waiting for a native answer when the store closes, and leaves it for repair", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ave-boot-session-index-"));
  const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
  const repository = new WindowsSessionRepository({ aveDir: dir, ...sessionSearchIndexPolicySource(() => undefined) });
  try {
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
    h.detectMxc.mockResolvedValue(MXC_OK);
    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()?.shells).toBe("mxc"));
    const answer = deferred<object>();
    h.startProbe.mockReturnValue(answer.promise);
    const openIndex = vi.spyOn(SessionSearchIndex.prototype, "open");
    try {
      await repository.saveSession(sessionId, [{ role: "user", content: "saved before closing" }]);
      const search = repository.searchSessionsWithCurrentPolicy("saved before closing");
      repository.closeSearchIndex();
      expect(await search).toEqual({ unanswered: "unavailable" });
      expect(existsSync(join(dir, "sessions", ".search-repair.json"))).toBe(true);
      answer.resolve(MXC_OK);
      await repository.searchIndexIdle();
      expect(openIndex).toHaveBeenCalledTimes(0);
    } finally {
      openIndex.mockRestore();
    }
  } finally {
    repository.closeSearchIndex();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([undefined, false])("retains indexes and recovers skipped writes across boots with preference %s", async (preference) => {
  const dir = mkdtempSync(join(tmpdir(), "ave-boot-session-index-"));
  const emptyDir = join(dir, "empty");
  const index = join(dir, "search", "index.db");
  const emptyIndex = join(emptyDir, "search", "index.db");
  const searchIndexPolicy = sessionSearchIndexPolicySource(() => preference);
  const beforeId = "aaaaaaaa-1111-2222-3333-444444444444";
  const duringId = "bbbbbbbb-1111-2222-3333-444444444444";
  try {
    const seed = new SessionRepository({ aveDir: dir });
    await seed.saveSession(beforeId, [{ role: "user", content: "retained evidence" }]);
    seed.closeSearchIndex();
    const originalIndex = readFileSync(index);
    const main = new WindowsSessionRepository({ aveDir: dir, ...searchIndexPolicy });
    const empty = new WindowsSessionRepository({ aveDir: emptyDir, ...searchIndexPolicy });
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
    h.detectMxc.mockResolvedValue(MXC_OLD);
    await initSandboxGate(harness.context(false, false));
    const openIndex = vi.spyOn(SessionSearchIndex.prototype, "open");
    try {
      await main.verifyOrRebuildSearchIndex();
      await empty.verifyOrRebuildSearchIndex();
      await main.saveSession(duringId, [{ role: "user", content: "new transcript evidence" }]);
      await empty.saveSession(duringId, [{ role: "user", content: "new transcript evidence" }]);
      await Promise.all([main.searchIndexIdle(), empty.searchIndexIdle()]);
      expect.soft(await main.searchSessionsWithCurrentPolicy("retained evidence")).toEqual({ unanswered: "unavailable" });
      expect.soft(readFileSync(index).equals(originalIndex)).toBe(true);
      expect.soft(existsSync(emptyIndex)).toBe(false);
      expect.soft(openIndex).not.toHaveBeenCalled();
    } finally {
      openIndex.mockRestore();
    }

    markSandboxGatePendingAtBoot();
    h.initialize.mockImplementationOnce(async () => {
      h.runtimeActive.mockReturnValue(true);
      h.offlineConfinement.mockReturnValue(true);
      return { isCurrent: h.runtimeActive };
    });
    h.detectMxc.mockResolvedValue(MXC_OK);
    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()?.shells).toBe("mxc"));
    const restarted = new WindowsSessionRepository({ aveDir: dir, ...searchIndexPolicy });
    const restartedEmpty = new WindowsSessionRepository({ aveDir: emptyDir, ...searchIndexPolicy });
    await restarted.verifyOrRebuildSearchIndex();
    await restartedEmpty.verifyOrRebuildSearchIndex();
    expect(await restarted.searchSessionsWithCurrentPolicy("retained evidence")).toHaveLength(1);
    expect(await restarted.searchSessionsWithCurrentPolicy("new transcript evidence")).toHaveLength(1);
    expect(await restartedEmpty.searchSessionsWithCurrentPolicy("new transcript evidence")).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("initSandboxGate — Windows sandbox HOME parent", () => {
  it("establishes the HOME parent first, before the sweep or the backend checks ask for it", async () => {
    h.detectMxc.mockImplementation(async () => {
      h.homesCalls.push("backend");
      return MXC_OK;
    });
    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(h.homesCalls).toContain("parent"));
    expect(h.homesCalls[0]).toBe("establish");
    expect(h.homesCalls.indexOf("establish")).toBeLessThan(h.homesCalls.indexOf("parent"));
    expect(h.homesCalls.indexOf("establish")).toBeLessThan(h.homesCalls.indexOf("backend"));
    expect(h.logger.info).toHaveBeenCalledWith({ mxcRuntimeRootState: "available" }, "boot: MXC runtime root proved");
  });

  it("logs a HOME parent that cannot be established and still finishes boot", async () => {
    h.establishHomesError = new Error("root not private");
    h.detectMxc.mockResolvedValue(MXC_OK);
    await expect(initSandboxGate(harness.context(true, false))).resolves.toBeUndefined();
    expect(h.homesCalls[0]).toBe("establish");
    expect(h.logger.warn).toHaveBeenCalledWith(
      { mxcRuntimeRootState: "unavailable", mxcRuntimeRootReason: "runtime-root-unproved" },
      "boot: Windows sandbox HOME root unavailable: %s", "root not private",
    );
    expect(h.checkDeps).not.toHaveBeenCalled();
    expect(getSandboxBootOutcome()).not.toBeNull();
  });

  it.each([["passing", MXC_OK], ["failing", MXC_OLD]] as const)(
    "reports the unproved root to Settings, starting no probe, whatever the container prerequisites (%s)", async (_case, prerequisites) => {
      h.establishHomesError = new Error("root not private");
      h.detectMxc.mockResolvedValue(prerequisites);
      await initSandboxGate(harness.context(true, false));
      await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ mxc: { state: "unavailable", reason: "runtime-root-unproved" } }));
      expect(h.startProbe).not.toHaveBeenCalled();
    });

  it("rejects an unproved root even with both sandbox settings off", async () => {
    h.establishHomesError = new Error("root not private");
    await initSandboxGate(harness.context(false, false));
    expect(getWindowsSandboxSubstrate()).toMatchObject({ mxc: { state: "unavailable", reason: "runtime-root-unproved" }, extensionPlan: { requestedBackend: "none", readiness: "rejected", reason: "request-rejected" } });
    expect(getSandboxHomesUnavailable()).toBe(true);
    expect(h.logger.warn).toHaveBeenCalledWith(
      { mxcRuntimeRootState: "unavailable", mxcRuntimeRootReason: "runtime-root-unproved" },
      "boot: Windows sandbox HOME root unavailable: %s", "root not private",
    );
    expect(h.detectMxc).toHaveBeenCalledOnce();
  });

  it.skipIf(ORIGINAL_PLATFORM !== "win32").each(["creation", "legacy upgrade"] as const)(
    "keeps boot running with the restart notice when runtime directory %s cannot start its helper", async (site) => {
      const runtime = await vi.importActual<typeof import("../../permissions/mxc-runtime-root.js")>("../../permissions/mxc-runtime-root.js");
      const { WINDOWS_RUNTIME_HOST } = await import("../../permissions/mxc-runtime-root-windows.js");
      const cacheHome = realpathSync.native(await mkdtemp(join(tmpdir(), "boot-runtime-helper-")));
      const root = join(cacheHome, runtime.AVE_APP_ID, "mxc-runtime");
      const sid = "S-1-5-21-1000";
      const identity = { volumeSerial: "0x0000000000000001", fileId: "0x00000000000000000000000000000002" };
      const fail = vi.fn(() => { throw windowsPathKindHelperUnavailable("Helper could not start", "ENOENT"); });
      const home = aveHome();
      setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home, sid });
      try {
        if (site === "legacy upgrade") mkdirSync(root, { recursive: true });
        h.establishHomes = () => runtime.establishMxcSandboxHomesParent({
          ...runtime.currentMxcRuntimeHost(), cacheHome, aveHome: home,
          windows: {
            ...WINDOWS_RUNTIME_HOST, createPrivateDirectory: fail, upgradeLegacyPrivateDirectory: fail,
            readFacts: () => ({
              exists: true, directory: true, attributes: 16, reparseTag: 0, reparseTarget: null, ancestors: [],
              ...identity, volumeSerialNumber: identity.volumeSerial, fileIndex: "0x0000000000000002", changeTime: "0x0000000000000003",
              currentUserSid: sid, elevated: false, canonical: root, fileSystemName: "NTFS",
              dacl: { identity, owner: sid, protected: true, nullDacl: false, aces: [{ type: 0, flags: 3, mask: 2032127, sid }] },
            }),
          },
        });
        const deliver = vi.fn(() => ({ accepted: true }));
        const context = {
          ...harness.context(true, false),
          host: createBootHostFixture({ desktop: createDesktopHostFixture() }),
          notificationService: { deliver } as unknown as ReturnType<typeof harness.context>["notificationService"],
        };
        await expect(initSandboxGate(context)).resolves.toBeUndefined();
        expect(fail).toHaveBeenCalledOnce();
        expect(getAveHomePrivacyFailure()).toMatchObject({ home, enforcement: "none", category: "helper-unavailable" });
        expect(isAveHomeConfigurationRefused(home)).toBe(true);
        expect(getHostShellExecutionPlan("host")).toMatchObject({ mode: "blocked", fallbackReason: "home-privacy-helper-unavailable" });
        expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ body: t("homePrivacy.helperUnavailableNotice") }));
      } finally {
        runtime._forgetMxcRuntimeRootForTest(cacheHome);
        await cleanupTmpDir(cacheHome);
      }
    });

  const hookBootCases = [false, true].flatMap(workers =>
    (["typed absence", "missing helper", "parent replaced", "parent redirected", "invalid ACL", "reparse point",
      "observation error", "proved root lost", "proved launcher lost"] as const)
      .map(evidence => ({ workers, evidence })));
  it.skipIf(ORIGINAL_PLATFORM !== "win32").each(hookBootCases)("routes hook and worker starts after boot with workers $workers and MXC $evidence", async ({ workers, evidence }) => {
    const { createHookCommandAuthorizer } = await import("../../hooks/hook-command-policy.js");
    const { PermissionManager } = await import("../../permissions/permission-manager.js");
    const { answeringRequestAndWait } = await import("../../__tests__/support/answering-approval-gate.js");
    const { assertExtensionStartAllowed } = await vi.importActual<typeof import("../../permissions/os-sandbox.js")>("../../permissions/os-sandbox.js");
    const runtime = await vi.importActual<typeof import("../../permissions/mxc-runtime-root.js")>("../../permissions/mxc-runtime-root.js");
    const { WINDOWS_RUNTIME_HOST } = await import("../../permissions/mxc-runtime-root-windows.js");
    const scratch = realpathSync.native(await mkdtemp(join(tmpdir(), "boot-hook-policy-")));
    const cacheHome = join(scratch, "cache");
    const absent = evidence === "typed absence";
    const replaceParent = evidence === "parent replaced" || evidence === "parent redirected";
    const missingLeaf = absent || replaceParent || evidence === "missing helper";
    const lossAfterBoot = evidence === "proved root lost" || evidence === "proved launcher lost";
    const parent = join(cacheHome, runtime.AVE_APP_ID);
    const root = join(parent, "mxc-runtime");
    const sid = "S-1-5-21-1000";
    const identity = { volumeSerial: "0x0000000000000001", fileId: `0x${"0".repeat(31)}2` };
    const readFacts = vi.fn(() => {
      if (evidence === "observation error") throw Object.assign(new Error("Root descriptor could not be read"), { code: "EACCES" });
      return { exists: true, directory: true, attributes: 16, reparseTag: 0, reparseTarget: null, ancestors: [],
        ...identity, volumeSerialNumber: identity.volumeSerial, fileIndex: "0x0000000000000002", changeTime: "0x0000000000000003",
        currentUserSid: sid, elevated: false, canonical: root, fileSystemName: "NTFS",
        dacl: { identity, owner: sid, protected: false, nullDacl: false, aces: [] } } as const;
    });
    const readPathFacts = vi.fn(WINDOWS_RUNTIME_HOST.readPathFacts);
    const createPrivateDirectory = vi.fn(() => {
      if (evidence === "missing helper") {
        throw Object.assign(new Error("Private directory creation did not find its helper"), { code: "ENOENT" });
      }
      if (replaceParent) {
        const originalParent = join(cacheHome, "original-parent");
        renameSync(parent, originalParent);
        if (evidence === "parent redirected") symlinkSync(originalParent, parent, "junction");
        else mkdirSync(parent);
      }
      return "target-absent" as const;
    });
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: scratch, sid });
    try {
      if (!lossAfterBoot) {
        if (evidence === "reparse point") {
          const target = join(scratch, "target");
          mkdirSync(target);
          mkdirSync(parent, { recursive: true });
          symlinkSync(target, root, "junction");
        } else if (!missingLeaf) {
          mkdirSync(root, { recursive: true });
        }
        h.establishHomes = () => runtime.establishMxcSandboxHomesParent({
          ...runtime.currentMxcRuntimeHost(), cacheHome, aveHome: join(scratch, "ave-home"),
          windows: { ...WINDOWS_RUNTIME_HOST, createPrivateDirectory, readPathFacts, readFacts },
        });
        h.requireLauncher.mockImplementation(() => { throw new Error("Launcher is missing"); });
        h.detectMxc.mockResolvedValue({ ...MXC_OLD, reason: "binary-missing" });
      }
      await initSandboxGate(harness.context(true, workers));
      if (!lossAfterBoot) {
        expect(createPrivateDirectory).toHaveBeenCalledTimes(missingLeaf ? 1 : 0);
        expect(readFacts).toHaveBeenCalledTimes(evidence === "invalid ACL" || evidence === "observation error" ? 1 : 0);
      }
      const requestAndWait = answeringRequestAndWait(() => ({ choice: "deny-once" }));
      const permissionManager = new PermissionManager(join(scratch, "permissions.json"));
      const authorize = createHookCommandAuthorizer({ permissionManager, approvalGate: { requestAndWait } });
      if (evidence === "proved launcher lost") {
        expect(h.assertLauncherPin).toHaveBeenCalledOnce();
        h.assertLauncherPin.mockImplementation(() => { throw new Error("Launcher changed after boot"); });
      }
      if (evidence === "proved root lost") {
        expect(h.homesCalls[0]).toBe("establish");
        h.proveRoot.mockImplementation(() => { throw new Error("Root changed after boot"); });
      }
      const authorizeHook = () => authorize({ id: "example:pre", hookType: "pre", command: ["printf", "ready"],
        hookPath: join(scratch, "hook.cmd"), configDir: scratch, source: "config" },
      { hookType: "pre", toolName: "read_file", input: {}, source: "builtin", category: "read",
        sessionId: "example", trustOrigin: "user-keyboard" }, scratch);
      if (absent) {
        expect.soft(getWindowsSandboxSubstrate()).toMatchObject({ mxc: { state: "unavailable", reason: "runtime-root-unproved" },
          extensionPlan: { selectedBackend: "none", readiness: workers ? "unavailable" : "off" } });
        const startWorker = () => assertExtensionStartAllowed({ holder: "worker" });
        if (workers) expect.soft(startWorker).toThrow(expect.objectContaining({ unconfinedCause: "no-backend" }));
        else expect.soft(startWorker).not.toThrow();
        await expect.soft(authorizeHook()).resolves.toMatchObject({ decision: "deny", reason: "user denied hook command" });
        expect(requestAndWait).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ forceExplicit: true }));
      } else {
        await expect.soft(authorizeHook()).rejects.toMatchObject({ code: "extension-readiness-refused" });
        expect.soft(getWindowsSandboxSubstrate()?.extensionPlan).toMatchObject({ readiness: "rejected", reason: "request-rejected" });
        expect.soft(requestAndWait).not.toHaveBeenCalled();
        expect(() => assertExtensionStartAllowed({ holder: "worker", commit: true })).toThrow(expect.objectContaining({ code: "extension-readiness-refused" }));
      }
    } finally {
      runtime._forgetMxcRuntimeRootForTest(cacheHome);
      await cleanupTmpDir(scratch);
    }
  });

  it.each([0, 1, null])("checks the boot process token (%s) for Off with both scopes disabled", async container => {
    h.token.mockImplementationOnce((handle, kind, value: Buffer, size, length: Buffer) => {
      if (handle !== -4 || kind !== 29 || size !== 4 || container === null) return 0;
      value.writeUInt32LE(container);
      length.writeUInt32LE(4);
      return 1;
    });
    await initSandboxGate(harness.context(false, false));
    expect(getWindowsSandboxSubstrate()?.extensionPlan?.readiness).toBe("off");
    expect(stdioRoute(false, true)).toBe(container === 0 ? "unconfined" : "denied");
    expect(h.token).toHaveBeenCalled();
  });

  it("keeps the extension plan off when the launcher was never installed", async () => {
    h.requireLauncher.mockImplementation(() => { throw new Error("launcher missing"); });
    h.detectMxc.mockResolvedValue({ ...MXC_OLD, reason: "binary-missing" });
    await initSandboxGate(harness.context(false, false));
    expect(getWindowsSandboxSubstrate()).toMatchObject({
      mxc: { state: "unavailable", reason: "binary-missing" },
      extensionPlan: { requestedBackend: "none", readiness: "off", reason: "not-requested" },
    });
  });

  it("reports the proved root with the sandbox setting off", async () => {
    await initSandboxGate(harness.context(false, false));
    expect(getSandboxHomesUnavailable()).toBe(false);
    expect(h.logger.info).toHaveBeenCalledWith({ mxcRuntimeRootState: "available" }, "boot: MXC runtime root proved");
    expect(h.detectMxc).toHaveBeenCalledOnce();
  });

  it("reports the proved root before a host prerequisites refusal", async () => {
    h.detectMxc.mockImplementation(async () => {
      expect(h.logger.info).toHaveBeenCalledWith({ mxcRuntimeRootState: "available" }, "boot: MXC runtime root proved");
      return MXC_OLD;
    });
    await initSandboxGate(harness.context(true, false));
    expect(h.logger.warn).toHaveBeenCalledWith(
      { mxcHostState: "unavailable", mxcHostReason: "container-unavailable" },
      expect.any(String), MXC_OLD.windowsBuild, MXC_OLD.detail,
    );
    expect(h.startProbe).not.toHaveBeenCalled();
  });

  it("reports the container prerequisites again once a later boot proves the root", async () => {
    h.establishHomesError = new Error("root not private");
    h.detectMxc.mockResolvedValue(MXC_OLD);
    await initSandboxGate(harness.context(true, false));
    __resetWindowsSandboxSubstrateForTest();
    h.establishHomesError = undefined;
    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ mxc: { state: "unavailable", reason: "container-unavailable" } }));
  });
});


const ABSENCE_FACTS = HOST_CONTAINER_ABSENCE_PROBE.probes;

it.each([
  true,
  false,
] as const)("preserves the host index when backend absence carries a warning (preference %s)", async (preference) => {
  const dir = mkdtempSync(join(tmpdir(), "ave-boot-session-index-"));
  const indexPath = join(dir, "search", "index.db");
  const sessionId = "aaaaaaaa-1111-2222-3333-444444444444";
  const searchIndexPolicy = sessionSearchIndexPolicySource(() => preference);
  const repository = new WindowsSessionRepository({ aveDir: dir, ...searchIndexPolicy });
  const warning = "host capability query could not complete";
  try {
    const seed = new SessionRepository({ aveDir: dir });
    await seed.saveSession(sessionId, [{ role: "user", content: "retained evidence" }]);
    seed.closeSearchIndex();
    const originalIndex = readFileSync(indexPath);
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
    const run = vi.fn(async () => ({
      code: 0, stderr: "",
      stdout: JSON.stringify({ ...HOST_CONTAINER_ABSENCE_PROBE, warnings: [warning] }),
    }));
    h.detectMxc.mockImplementation(() => detectMxcPrerequisites({
      platform: "win32", arch: "x64", resourcePath: "C:\\example\\resources", windowsBuild: null,
      systemRoot: "C:\\Windows", probeDirectory: "C:\\example\\probe", exists: () => true,
      sha256: async () => pinnedWxcExecSha256("x64") ?? "", run,
    }));
    await initSandboxGate(harness.context(false, false));
    expect(run).toHaveBeenCalledOnce();

    const openIndex = vi.spyOn(SessionSearchIndex.prototype, "open");
    const discardIndex = vi.spyOn(SessionSearchIndex.prototype, "discard");
    try {
      await repository.verifyOrRebuildSearchIndex();
      await repository.saveSession(sessionId, [{ role: "user", content: "changed evidence" }]);
      await repository.searchIndexIdle();
      expect.soft((await refreshWindowsBackgroundAdmission()).searchIndexPolicy(preference)).toBe("inactive");
      expect.soft((await refreshWindowsBackgroundAdmission()).areSwitchesAvailable()).toBe(false);
      expect.soft(openIndex).toHaveBeenCalledTimes(0);
      expect.soft(discardIndex).toHaveBeenCalledTimes(0);
      expect(existsSync(indexPath) && readFileSync(indexPath).equals(originalIndex)).toBe(true);
    } finally {
      openIndex.mockRestore();
      discardIndex.mockRestore();
    }
  } finally {
    repository.closeSearchIndex();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  { label: "partial probe", response: { error: HOST_CONTAINER_ABSENCE_PROBE.error, probes: { baseContainerApiPresent: false } } },
  { label: "missing host fact", response: { ...HOST_CONTAINER_ABSENCE_PROBE,
    probes: { ...ABSENCE_FACTS, baseContainerSupportsEnumeratePaths: undefined } } },
  { label: "contradictory enumeration", response: { ...HOST_CONTAINER_ABSENCE_PROBE,
    probes: { ...ABSENCE_FACTS, baseContainerSupportsEnumeratePaths: true } } },
  { label: "contradictory proxy support", response: { ...HOST_CONTAINER_ABSENCE_PROBE,
    probes: { ...ABSENCE_FACTS, baseContainerSupportsIdentitylessLoopbackProxy: true } } },
  { label: "generic detector error", response: { ...HOST_CONTAINER_ABSENCE_PROBE, error: "host capability query failed" } },
  { label: "duplicate raw API fact", response: JSON.stringify(HOST_CONTAINER_ABSENCE_PROBE).replace(
    '"baseContainerApiPresent":false', '"baseContainerApiPresent":true,"baseContainerApiPresent":false',
  ) },
  { label: "definitive host absence", response: HOST_CONTAINER_ABSENCE_PROBE, available: true },
  { label: "container API present", mxc: { ...MXC_OLD, baseContainerApiPresent: true } },
  { label: "container API fact missing", mxc: MXC_OLD },
  { label: "contradictory container facts", mxc: { ...NO_CONTAINER, baseContainerApiPresent: true } },
  { label: "launcher missing", mxc: { ...MXC_OLD, reason: "binary-missing" } },
  { label: "launcher mismatched", mxc: { ...MXC_OLD, reason: "launcher-mismatch" } },
  { label: "probe failed", mxc: { ...MXC_OLD, reason: "probe-failed" } },
  { label: "runtime root unproved", mxc: NO_CONTAINER, rootFailed: true },
])("projects settings and admits unconfined inference only with boot evidence: $label", async ({ mxc, response, available, rootFailed }) => {
  try {
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
    if (rootFailed) h.establishHomesError = new Error("root not private");
    const run = vi.fn(async () => ({
      code: 0, stdout: typeof response === "string" ? response : JSON.stringify(response), stderr: "",
    }));
    if (response) {
      h.detectMxc.mockImplementation(() => detectMxcPrerequisites({
        platform: "win32", arch: "x64", resourcePath: "C:\\example\\resources", windowsBuild: null,
        systemRoot: "C:\\Windows", probeDirectory: "C:\\example\\probe", exists: () => true,
        sha256: async () => pinnedWxcExecSha256("x64") ?? "", run,
      }));
    } else {
      h.detectMxc.mockResolvedValue(mxc);
    }
    await initSandboxGate(harness.context(false, false));
    if (response) expect(run).toHaveBeenCalledOnce();

    const settingsService = {
      getAll: () => DEFAULT_SETTINGS,
      get: (key: keyof typeof DEFAULT_SETTINGS) => DEFAULT_SETTINGS[key],
      hasStoredSecret: async () => false,
    };
    const resolveScope = vi.fn(() => { throw new Error("unexpected local build"); });
    const memoryMap = createMemoryMapRuntime({ settingsService, providerFetch: () => vi.fn() } as unknown as IpcDeps, resolveScope);
    const generalSettings = await rendererSettingsSnapshot(settingsService as unknown as IpcDeps["settingsService"]);
    const embeddingSettings = await memoryMap.settingsGet();
    expect.soft(Object.hasOwn(generalSettings.features ?? {}, "sessionIndexingWithoutContainment")).toBe(Boolean(available));
    expect.soft(Object.hasOwn(embeddingSettings, "localInferenceWithoutSandbox")).toBe(Boolean(available));
    if (available) {
      expect(assertLocalEmbeddingRuntime(undefined, await refreshWindowsBackgroundAdmission())).toBe("unconfined");
      h.detectMxc.mockResolvedValue(MXC_OLD);
      expect((await refreshWindowsBackgroundAdmission()).areSwitchesAvailable()).toBe(false);
    }
    else await expect((async () => memoryMap.build(undefined, "11111111-1111-4111-8111-111111111111",
      {} as Parameters<typeof memoryMap.build>[2], {}, () => {}))())
      .rejects.toMatchObject({ code: "local-runtime-unavailable" });
    expect(resolveScope).not.toHaveBeenCalled();
  } finally {
  }
});

describe("initSandboxGate — Windows MXC substrate", () => {
  it.each([
    [true, false],
    [false, true],
  ])("starts the relay for shell=%s and worker=%s when the host has no container backend", async (shell, worker) => {
    h.detectMxc.mockResolvedValue(MXC_OLD);

    await initSandboxGate(harness.context(shell, worker));

    expect(h.checkDeps).not.toHaveBeenCalled();
    expect(h.initialize).toHaveBeenCalledOnce();
    expect(h.initialize.mock.calls[0]?.[0]).toMatchObject({ windows: { externalConfinement: true } });
    expect(getWindowsSandboxSubstrate()).toMatchObject({ shells: shell ? "approved-host" : "none", extensions: "none" });
    expect(detectSandboxCapability().confines).toEqual({ filesystem: false, process: false, network: false });
  });

  it("does not probe or initialize the legacy account on a provisioned host", async () => {
    h.detectMxc.mockResolvedValue(MXC_OLD);

    await initSandboxGate(harness.context(true, true));

    expect(h.checkDeps).not.toHaveBeenCalled();
    expect(h.initialize).toHaveBeenCalledOnce();
    expect(h.initialize.mock.calls[0]?.[0]?.windows).toEqual({ externalConfinement: true });
  });

  it("withholds boot shell evidence when the measured launcher changes before publication", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    const measured = { ...MXC_OK, rawIpProbe: { rawIp: "blocked", reason: "blocked", evidenceKind: "measured", reachableTargets: [], udpArrival: "absent" } };
    const result = deferred<typeof measured>();
    h.startProbe.mockReturnValue(result.promise);
    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(h.startProbe).toHaveBeenCalledOnce());
    h.requireLauncher.mockReturnValue("replacement launcher");
    result.resolve(measured);
    await afterQueuedCallbacks();
    expect(getWindowsSandboxSubstrate()).toMatchObject({ shells: "approved-host", mxc: { state: "unavailable", reason: "launcher-mismatch" } });
    expect(getWindowsSandboxSubstrate()?.shellEgressProtocolCoverage).toBeUndefined();
    expect(getWindowsMxcShellEgressMeasurement()).toBeUndefined();
  });

  it("checks the parser's start without a proxy after the shell route is out, and a refusal leaves that route", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    const shell = deferred<typeof MXC_OK>();
    const parser = deferred<unknown>();
    h.startProbe.mockReturnValue(shell.promise);
    h.parserProbe.mockReturnValue(parser.promise);
    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(h.startProbe).toHaveBeenCalledOnce());
    await afterQueuedCallbacks();
    expect(h.parserProbe).not.toHaveBeenCalled();
    shell.resolve(MXC_OK);
    await vi.waitFor(() => expect(h.parserProbe).toHaveBeenCalledOnce());
    const launcher = h.parserProbe.mock.calls[0]?.[0] as string;
    expect(getHostShellExecutionPlan()).toMatchObject({ substrate: "mxc", sandboxed: true });
    parser.resolve({ state: "unavailable", reason: "powershell-start-failed", detail: "base-container-start-failed", windowsBuild: null });
    await afterQueuedCallbacks();
    expect(parserStartsWithoutProxy(launcher)).toBe(false);
    expect(getHostShellExecutionPlan()).toMatchObject({ substrate: "mxc", sandboxed: true });
  });

  it("reaches the parser's form without a proxy once its start is proven", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(h.parserProbe).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(parserStartsWithoutProxy(h.parserProbe.mock.calls[0]?.[0] as string)).toBe(true));
  });

  it("starts the real container probe at boot with nothing saved and carries shells in containers once it passes", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    let settle!: (value: typeof MXC_OK) => void;
    h.startProbe.mockReturnValue(new Promise(resolve => { settle = resolve; }));
    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(h.startProbe).toHaveBeenCalledOnce());
    expect(getWindowsSandboxSubstrate()).toMatchObject({ shells: "approved-host", mxc: { state: "checking" } });
    expect(h.logger.info).toHaveBeenCalledWith({ mxcRuntimeRootState: "available" }, "boot: MXC runtime root proved");
    expect(h.logger.info).toHaveBeenCalledWith({ mxcHostState: "available" }, "boot: MXC host prerequisites satisfied");
    expect(getHostShellExecutionPlan()).toMatchObject({ mode: "blocked", fallbackReason: "sandbox-start-pending", sandboxed: false });
    settle(MXC_OK);
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ shells: "mxc", mxc: { state: "available" } }));
    expect(getWindowsSandboxSubstrate()).not.toHaveProperty("shellLocalNetworkAccess");
    expect(getHostShellExecutionPlan()).toMatchObject({ substrate: "mxc", sandboxed: true });
    expect(h.logger.info).toHaveBeenCalledWith(
      { mxcShellState: "available" }, "boot: MXC shell start probe succeeded in %d ms", expect.any(Number),
    );
    expect(h.startProbe).toHaveBeenCalledOnce();
  });

  // The walk and the comparison are both asked of the worker no other installation uses.
  const OWN_WORKER_POWERSHELL = { ...POWERSHELL, ownWorker: true };
  const ADOPTION_LOG = "PowerShell installation check adopted for the first container command";

  it("starts the installation proof beside the container probe and adopts it only when a container command asks", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    let settle!: (value: typeof MXC_OK) => void;
    h.startProbe.mockReturnValue(new Promise(resolve => { settle = resolve; }));
    h.proofState.mockReturnValue({ state: "pending" });
    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(h.provenPowerShell).toHaveBeenCalledExactlyOnceWith([OWN_WORKER_POWERSHELL]));
    // The walk is done before shells settle, so nothing but the design keeps settling from adopting it.
    h.proofState.mockReturnValue({ state: "ready", elapsedMs: 7 });
    h.provenPowerShell.mockResolvedValue({ identity: "system-volume:powershell" });
    settle(MXC_OK);
    await vi.waitFor(() => expect(getHostShellExecutionPlan()).toMatchObject({ substrate: "mxc" }));
    await new Promise(resolve => setTimeout(resolve, 20));
    // Settling shells looks at nothing again and hands nothing over.
    expect(h.provenPowerShell).toHaveBeenCalledOnce();
    expect(h.adoptProof).not.toHaveBeenCalled();
    // Its snapshot is still needed, so the worker stays until the adoption.
    expect(h.endProof).not.toHaveBeenCalled();
    await Promise.all([adoptOfferedWindowsInstallation(), adoptOfferedWindowsInstallation()]);
    // The two commands share the one look made after they asked; a later command makes none.
    await adoptOfferedWindowsInstallation();
    expect(h.provenPowerShell).toHaveBeenCalledTimes(2);
    expect(h.provenPowerShell).toHaveBeenLastCalledWith([OWN_WORKER_POWERSHELL]);
    await vi.waitFor(() => expect(h.endProof).toHaveBeenCalledExactlyOnceWith(OWN_WORKER_POWERSHELL));
    expect(h.adoptProof).toHaveBeenCalledExactlyOnceWith(POWERSHELL.executable, POWERSHELL.roots, "system-volume:powershell");
    expect(h.logger.debug).toHaveBeenCalledWith({ elapsedMs: expect.any(Number), proven: true }, ADOPTION_LOG);
    expect(h.resolvePowerShell).not.toHaveBeenCalled();
  });

  it("keeps timers running while a command waits for the pending proof", async () => {
    h.proofState.mockReturnValue({ state: "pending" });
    const adopting = startContainedPowerShellCheck()?.adopt();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.adoptProof).not.toHaveBeenCalled();
    h.proofState.mockReturnValue({ state: "ready", elapsedMs: 7 });
    h.provenPowerShell.mockResolvedValue({ identity: "system-volume:powershell" });
    await adopting;
    expect(h.adoptProof).toHaveBeenCalledOnce();
    expect(h.resolvePowerShell).not.toHaveBeenCalled();
  });

  it.each([
    { label: "a refused installation", state: { state: "refused", elapsedMs: 7 }, looks: 1 },
    { label: "a worker failure or timeout", state: undefined, looks: 1 },
    { label: "a tree that changed since the walk", state: { state: "ready", elapsedMs: 7 }, looks: 2 },
  ])("adopts nothing after $label and ends the wait", async ({ state, looks }) => {
    h.proofState.mockReturnValue(state);
    await startContainedPowerShellCheck()?.adopt();
    expect(h.logger.debug).toHaveBeenCalledWith({ elapsedMs: expect.any(Number), proven: false }, ADOPTION_LOG);
    expect(h.provenPowerShell).toHaveBeenCalledTimes(looks);
    expect(h.adoptProof).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(h.endProof).toHaveBeenCalledExactlyOnceWith(OWN_WORKER_POWERSHELL));
  });

  it("adopts nothing and settles when the look itself fails", async () => {
    h.proofState.mockReturnValue({ state: "ready", elapsedMs: 7 });
    h.provenPowerShell.mockRejectedValue(new Error("proof client failed"));
    await expect(startContainedPowerShellCheck()?.adopt()).resolves.toBeUndefined();
    expect(h.adoptProof).not.toHaveBeenCalled();
  });

  it("waits for a walk of any length and adopts its verdict", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      h.proofState.mockReturnValue({ state: "pending" });
      let settled = false;
      const adopting = startContainedPowerShellCheck()?.adopt().then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(settled).toBe(false);
      expect(h.endProof).not.toHaveBeenCalled();
      h.proofState.mockReturnValue({ state: "ready", elapsedMs: 120_000 });
      h.provenPowerShell.mockResolvedValue({ identity: "system-volume:powershell" });
      await vi.advanceTimersByTimeAsync(1_000);
      await adopting;
      expect(h.adoptProof).toHaveBeenCalledExactlyOnceWith(POWERSHELL.executable, POWERSHELL.roots, "system-volume:powershell");
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers no adoption when shells settle outside containers", async () => {
    const earlier = vi.fn(async () => {});
    offerWindowsInstallationAdoption(earlier);
    h.detectMxc.mockResolvedValue(MXC_OK);
    h.startProbe.mockResolvedValue({ state: "unavailable", reason: "powershell-start-failed", detail: "nonzero-exit", windowsBuild: "10.0.26300.9711" });
    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ shells: "approved-host", mxc: { state: "unavailable" } }));
    await adoptOfferedWindowsInstallation();
    expect(earlier).toHaveBeenCalledOnce();
    expect(h.provenPowerShell).toHaveBeenCalledOnce();
    expect(h.adoptProof).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(h.endProof).toHaveBeenCalledExactlyOnceWith(OWN_WORKER_POWERSHELL));
    expect(h.resolvePowerShell).not.toHaveBeenCalled();
  });

  it("makes no installation proof when only extensions start a container probe", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    h.assertHolderRuntime.mockImplementation(() => {});
    await initSandboxGate({ ...harness.context(false, true), host: createBootHostFixture({ isPackaged: true }) });
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ extensions: "mxc" }));
    expect(h.startProbe).toHaveBeenCalledOnce();
    expect(h.provenPowerShell).not.toHaveBeenCalled();
  });

  it("skips the container start probe when only extensions asked for confinement", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    await initSandboxGate(harness.context(false, true));
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ shells: "none", extensions: "none" }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.startProbe).not.toHaveBeenCalled();
  });

  it("selects a ready extension backend on packaged boot with verified holder assets", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);

    h.assertHolderRuntime.mockImplementation(() => {});
    await initSandboxGate({ ...harness.context(true, true), host: createBootHostFixture({ isPackaged: true }) });

    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({
      shells: "mxc", extensions: "mxc",
      extensionPlan: { selectedBackend: "mxc", readiness: "ready", reason: "ready" },
    }));
    expect(getSandboxBootOutcome()).toMatchObject({ action: "activate", reason: "activate-windows-mxc-proxy-only" });
    expect(isMxcExtensionBackendSelected()).toBe(true);
  });

  it("refuses extension starts when the packaged holder assets fail proof", async () => {
    h.assertHolderRuntime.mockImplementation(() => { throw new MxcImagePathUnverifiedError(); });
    h.detectMxc.mockResolvedValue(MXC_OK);
    await initSandboxGate({ ...harness.context(false, true), host: createBootHostFixture({ isPackaged: true }) });
    expect(getWindowsSandboxSubstrate()).toMatchObject({
      extensionPlan: { selectedBackend: "none", readiness: "rejected", reason: "request-rejected" },
    });
  });

  it.each(["shell and worker", "worker only"] as const)("starts the relay for %s confinement", async (scope) => {
    const shells = scope === "shell and worker";
    if (!shells) h.assertHolderRuntime.mockImplementation(() => {});
    h.detectMxc.mockResolvedValue(MXC_OK);

    await initSandboxGate(harness.context(shells, true));

    expect(h.checkDeps).not.toHaveBeenCalled();
    expect(h.initialize).toHaveBeenCalledOnce();
    expect(h.initialize.mock.calls[0]?.[0]).toMatchObject({ windows: { externalConfinement: true } });
    expect(getSandboxBootOutcome()).toMatchObject({
      action: "activate", reason: "activate-windows-mxc-proxy-only", dependencyErrors: [], causes: [],
    });
    if (shells) {
      await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ shells: "mxc", extensions: "none", shellEgressIdentity: "kernel-channel" }));
      expect(detectSandboxCapability().reason).toContain("agent shell commands run in containers");
      expect(getHostShellExecutionPlan()).toMatchObject({ mode: "os-sandbox", substrate: "mxc" });
      expect(detectShellSandboxCapability().confines).toEqual({ filesystem: false, process: false, network: false });
      expect(detectPluginWorkerSandboxCapability().kind).toBe("none");
    } else {
      await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ extensions: "mxc" }));
      expect(detectPluginWorkerSandboxCapability()).toMatchObject({ kind: "none", reason: expect.stringContaining("container selection") });
      const warned = h.logger.warn.mock.calls.map(call => call.find(arg => typeof arg === "string") ?? "");
      expect(warned.filter(text => text.includes("extension confinement is ON"))).toEqual([]);
    }
  });

  it("uses approved-host shells with shared identity and logs why containers are unavailable", async () => {
    h.detectMxc.mockResolvedValue(MXC_OLD);

    await initSandboxGate(harness.context(true, false));

    expect(getWindowsSandboxSubstrate()).toMatchObject({
      shells: "approved-host",
      shellEgressIdentity: "shared",
      mxc: { state: "unavailable", reason: "container-unavailable" },
    });
    expect(getHostShellExecutionPlan()).toMatchObject({ mode: "plain", substrate: "none", requiresExplicitUserApproval: true });
    expect(h.logger.warn).toHaveBeenCalledWith(
      { mxcHostState: "unavailable", mxcHostReason: "container-unavailable" },
      "boot: MXC host prerequisites unavailable (build %s): %s",
      "10.0.22631.4317",
      "no container API",
    );
  });

  it.each(["shell", "worker"] as const)("starts the relay with only %s confinement requested and no usable backend", async scope => {
    h.detectMxc.mockResolvedValue(MXC_OLD);

    await initSandboxGate(harness.context(scope === "shell", scope === "worker"));

    expect(h.initialize).toHaveBeenCalledOnce();
    expect(getSandboxBootOutcome()).toMatchObject({ action: "activate", reason: "activate-windows-mxc-proxy-only" });
    expect(getWindowsSandboxSubstrate()).toMatchObject({
      shells: scope === "shell" ? "approved-host" : "none", extensions: "none",
    });
    expect(h.checkDeps).not.toHaveBeenCalled();
    if (scope === "worker") return;

    const plan = getHostShellExecutionPlan();
    expect(plan).toMatchObject({ mode: "plain", sandboxed: false, fallbackReason: "active-sandbox-not-shell-contained", requiresExplicitUserApproval: true });
    expect(requiresUnsandboxedShellAsk(plan)).toBe(true);
    expect(plan.capability.confines).toEqual({ filesystem: false, process: false, network: false });
    expect(decidePermission({
      tool: { name: "powershell", source: "builtin", kind: "shell" }, mode: "strict", headless: false,
      shell: { sandboxed: plan.sandboxed, readOnlyProven: true, unproven: false, destructive: false },
    })).toMatchObject({ outcome: "ask" });
  });

  it("never aborts on Windows: an explicit extension request without an extension backend still gets contained shells and a loud warning", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "1");

    await initSandboxGate(harness.context(true, false));

    expect(getSandboxBootOutcome()).toMatchObject({ action: "activate", reason: "activate-windows-mxc-proxy-only", onSignal: "explicit-env" });
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ shells: "mxc", extensions: "none" }));
    expect(detectPluginWorkerSandboxCapability().kind).toBe("none");
    expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining("plugin workers, plugin children, plugin hooks and MCP stdio servers each wait for a per-start approval and then run with NO OS isolation"));
  });

  it.each([["link", "boundary-link"], ["unlisted", "boundary-unlisted"]] as const)(
    "publishes an unverifiable Ave home read boundary (%s) as the privacy refusal, not the generic degrade", async (reason, category) => {
      const home = "C:\\Users\\alice\\.ave";
      h.detectMxc.mockResolvedValue(MXC_OK);
      h.initialize.mockRejectedValue(Object.assign(new Error(`sandbox: refusing confinement: ${home}\\logs is a link or reparse point`),
        { code: "ave-home-boundary-unverified", reason, home }));
      const context = harness.context(true, true);

      await initSandboxGate(context);

      // No proxy-only retry: every confined start would refuse the same boundary.
      expect(h.initialize).toHaveBeenCalledOnce();
      expect(getSandboxBootOutcome()).toMatchObject({ action: "degrade", reason: "degrade-ave-home-boundary-unverified",
        causes: ["ave-home-privacy-failed"], dependencyErrors: ["ave-home-boundary-unverified"] });
      expect(getAveHomePrivacyFailure()).toMatchObject({ enforcement: "none", home, category });
      expect(() => assertAveHomePrivacyForConfinement()).toThrow("Fix the folder permissions and restart Ave.");
      expect(detectPluginWorkerSandboxCapability().kind).toBe("none");
      expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining("read boundary could not be verified"), "ave-home-boundary-unverified", category,
        "Each extension start asks for approval until the folder is fixed.");
      // Logs carry codes only: the error's paths never reach the boot log.
      for (const call of [...h.logger.warn.mock.calls, ...h.logger.error.mock.calls, ...h.logger.info.mock.calls]) {
        expect(JSON.stringify(call)).not.toContain("alice");
      }
      await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ shells: "none", extensions: "none" }));
    });

  it.each([["link", "boundary-link"], ["unlisted", "boundary-unlisted"]] as const)(
    "asks for every default shell after a worker-only boot publishes an unverifiable boundary (%s)", async (reason, category) => {
      h.detectMxc.mockResolvedValue(MXC_OK);
      h.initialize.mockRejectedValue(Object.assign(new Error("sandbox: refusing confinement"),
        { code: "ave-home-boundary-unverified", reason, home: "C:\\Users\\alice\\.ave" }));

      // Worker confinement on, shell scope off: the shell intent stays false.
      await initSandboxGate(harness.context(false, true));

      expect(h.initialize).toHaveBeenCalledOnce();
      expect(getAveHomePrivacyFailure()).toMatchObject({ enforcement: "none", category });
      const plan = getHostShellExecutionPlan();
      expect(plan).toMatchObject({ requestedSandbox: false, mode: "plain", fallbackReason: "disabled-by-setting", requiresExplicitUserApproval: true });
      expect(requiresUnsandboxedShellAsk(plan)).toBe(true);
      expect(requiresUnsandboxedShellAsk(getHostShellExecutionPlan("host"))).toBe(true);
    });

  // The boundary pin wraps a helper failure as an unlisted boundary with the marked error as its cause (os-sandbox.ts pinBoundaryFacts).
  it.each([
    ["timeout", windowsPathKindHelperUnavailable("Windows path facts helper did not answer within 15000 ms", "ETIMEDOUT")],
    ["launch failure", windowsPathKindHelperUnavailable("Windows path facts helper could not start (ENOENT)", "ENOENT")],
  ] as const)("publishes a path-facts helper %s during the boundary pin as helper-unavailable: no waiver, shells are denied", async (_label, cause) => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    h.initialize.mockRejectedValue(Object.assign(new Error("sandbox: refusing confinement, the Ave home read boundary cannot be projected", { cause }),
      { code: "ave-home-boundary-unverified", reason: "unlisted", home: "C:\\Users\\alice\\.ave" }));

    const context = harness.context(false, true);
    await initSandboxGate(context);

    expect(getAveHomePrivacyFailure()).toMatchObject({ enforcement: "none", category: "helper-unavailable" });
    expect(() => assertAveHomePrivacyForConfinement()).toThrow("Restart Ave; if it persists, reinstall Ave.");
    expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining("read boundary could not be verified"), "ave-home-boundary-unverified", "helper-unavailable",
      "Extensions stay blocked until a restart; if it persists, reinstall Ave.");
    for (const plan of [getHostShellExecutionPlan(), getHostShellExecutionPlan("host")]) {
      expect(plan).toMatchObject({ mode: "blocked", fallbackReason: "home-privacy-helper-unavailable", requiresExplicitUserApproval: false });
      expect(requiresUnsandboxedShellAsk(plan)).toBe(false);
    }
  });

  // A profile-child home's container deny rows are pinned through the same helper, so a proxy-only start cannot isolate it.
  it("refuses contained shells on a proxy-only start when the home privacy helper gave no answer", async () => {
    setAveHomePrivacyAtBoot({ enforcement: "none", home: "C:\\Users\\alice\\.ave", category: "helper-unavailable", reason: "no answer" });
    h.detectMxc.mockResolvedValue(MXC_OK);
    const context = harness.context(true, true);

    await initSandboxGate(context);

    expect(h.initialize).not.toHaveBeenCalled();
    expect(getSandboxBootOutcome()).toMatchObject({ action: "degrade", reason: "degrade-ave-home-privacy-failed" });
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ shells: "none" }));
    for (const plan of [getHostShellExecutionPlan(), getHostShellExecutionPlan("host")]) {
      expect(plan).toMatchObject({ mode: "blocked", sandboxed: false, substrate: "none", fallbackReason: "home-privacy-helper-unavailable" });
    }
  });

  it("keeps the proxy-only container route for an approvable home privacy failure", async () => {
    setAveHomePrivacyAtBoot({ enforcement: "none", home: "C:\\Users\\alice\\.ave", category: "read-back-failed", reason: "read-back failed" });
    h.detectMxc.mockResolvedValue(MXC_OK);

    await initSandboxGate(harness.context(true, true));

    expect(getSandboxBootOutcome()).toMatchObject({ action: "activate", reason: "activate-windows-mxc-proxy-only" });
    await vi.waitFor(() => expect(getHostShellExecutionPlan()).toMatchObject({ mode: "os-sandbox", substrate: "mxc" }));
  });

  it("keeps the ordinary sandbox-off plan when a worker-only boot fails for another reason", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    h.initialize.mockRejectedValue(Object.assign(new Error("proxy failed to bind"), { code: "EADDRINUSE" }));

    await initSandboxGate(harness.context(false, true));

    const plan = getHostShellExecutionPlan();
    expect(plan).toMatchObject({ requestedSandbox: false, fallbackReason: "disabled-by-setting", requiresExplicitUserApproval: false });
    expect(plan.identity.endsWith(":ask")).toBe(false);
    expect(requiresUnsandboxedShellAsk(plan)).toBe(false);
  });

  it("puts shells on the forced ask when the proxy-only start itself fails", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    h.initialize.mockRejectedValue(Object.assign(new Error("proxy failed to bind"), { code: "EADDRINUSE" }));

    await initSandboxGate(harness.context(true, false));

    expect(h.initialize).toHaveBeenCalledOnce();
    expect(h.initialize.mock.calls[0]?.[0]).toHaveProperty("windows.externalConfinement", true);
    expect(getSandboxBootOutcome()).toMatchObject({ action: "degrade", reason: "degrade-windows-init-failed", causes: ["init-failed"] });
    expect(detectShellSandboxCapability().kind).toBe("none");
    const plan = getHostShellExecutionPlan();
    expect(plan).toMatchObject({ platform: "win32", mode: "plain", sandboxed: false, fallbackReason: "requested-sandbox-unavailable", requiresExplicitUserApproval: true });
    expect(requiresUnsandboxedShellAsk(plan)).toBe(true);
    expect(plan).not.toHaveProperty("installHints");
  });

  it("keeps the generic Windows degrade for any other initialization failure", async () => {
    h.detectMxc.mockResolvedValue(MXC_OLD);
    h.initialize.mockRejectedValue(Object.assign(new Error("proxy failed to bind"), { code: "EADDRINUSE" }));

    await initSandboxGate(harness.context(true, true));

    expect(getSandboxBootOutcome()).toMatchObject({ action: "degrade", reason: "degrade-windows-init-failed", causes: ["init-failed"] });
    expect(getAveHomePrivacyFailure()).toBeUndefined();
    expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining("isolation=none"));
  });

  it.each([
    { label: "a mapped drive", rows: [{ row: "M:\\alice\\.ssh", reason: "mapped-drive" as const }], cause: "windows-deny-unenforceable", kind: "network" },
    { label: "a local helper failure", rows: [{ row: "C:\\alice\\.ssh", reason: "helper-unavailable" as const }], cause: "windows-deny-path-unenforceable", kind: "path" },
    { label: "a share next to a device row", rows: [{ row: "\\\\srv\\s\\x", reason: "share" as const }, { row: "\\\\.\\pipe\\x", reason: "device" as const }], cause: "windows-deny-path-unenforceable", kind: "path" },
  ])("routes an unenforceable Windows deny on $label to the forced sandbox-unavailable question with its own cause, never a proxy-only retry", async ({ rows, cause, kind }) => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    h.initialize.mockRejectedValue(new ObligationRefusedError(rows));
    try {
      await initSandboxGate(harness.context(true, true));

      expect(h.initialize).toHaveBeenCalledTimes(1);
      expect(getSandboxBootOutcome()).toMatchObject({ action: "degrade", reason: "degrade-windows-init-failed", causes: [cause] });
      expect(windowsDenyUnenforceableAtBoot()).toBe(kind);
      const plan = getHostShellExecutionPlan();
      expect(plan).toMatchObject({ mode: "plain", fallbackReason: "requested-sandbox-unavailable", requiresExplicitUserApproval: true });
      expect(requiresUnsandboxedShellAsk(plan)).toBe(true);
    } finally {
      setWindowsDenyUnenforceableAtBoot(undefined);
    }
  });

  it("clears an earlier deny refusal after Windows sandbox initialization succeeds", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    setWindowsDenyUnenforceableAtBoot("path");
    try {
      await initSandboxGate(harness.context(true, true));
      expect(getSandboxBootOutcome()).toMatchObject({ action: "activate" });
      expect(windowsDenyUnenforceableAtBoot()).toBeUndefined();
    } finally {
      setWindowsDenyUnenforceableAtBoot(undefined);
    }
  });

  it("records the withdrawn substrate when the sandbox runtime fails to initialize", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    h.initialize.mockRejectedValue(new Error("proxy failed to bind"));

    await initSandboxGate(harness.context(true, false));

    expect(getSandboxBootOutcome()).toMatchObject({ action: "degrade" });
    expect(getWindowsSandboxSubstrate()).toMatchObject({ shells: "none", extensions: "none", mxc: { state: "checking" } });
    expect(h.startProbe).not.toHaveBeenCalled();
    expect(getHostShellExecutionPlan().substrate).not.toBe("mxc");
  });

  it("does not retry relay startup when the relay fails and containers are unavailable", async () => {
    h.detectMxc.mockResolvedValue(MXC_OLD);
    h.initialize.mockRejectedValue(new Error("relay failed to bind"));

    await initSandboxGate(harness.context(true, false));

    expect(h.initialize).toHaveBeenCalledOnce();
    expect(getSandboxBootOutcome()).toMatchObject({ action: "degrade" });
    expect(getWindowsSandboxSubstrate()).toMatchObject({ shells: "none", extensions: "none" });
  });

  it.each(["blocked", "arrived", "reset", "relay lost", "disabled", "invalidated", "failed", "MCP server started"] as const)(
    "settles a verified start while its packet watch is pending (%s)", async scenario => {
      setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
      h.detectMxc.mockResolvedValue(MXC_OK);
      const watch = deferred<unknown>();
      let exit: (() => void) | undefined;
      h.startProbe.mockImplementationOnce((_launcher, early) => {
        exit = () => early.onAnswer(MXC_OK);
        return watch.promise;
      });
      await initSandboxGate(harness.context(true, false));
      await vi.waitFor(() => expect(exit).toBeDefined());
      const ticket = joinWindowsBootProbe();
      expect(ticket).toBeDefined();
      const ready = waitForShellRouteSettled();
      if (!exit) throw new Error("No pending container start");
      exit();
      expect(await ready).toBe(true);
      const read = await sessionSearchIndexPolicySource(() => false).refreshSearchIndexPolicy(ticket);
      expect(read()).toBe("enabled-with-recovery");
      expect(h.startProbe).toHaveBeenCalledOnce();
      expect(getWindowsMxcShellEgressMeasurement()).toBeUndefined();
      expect(getHostShellExecutionPlan().egressProtocolCoverage.rawIp).toBe("unknown");
      const proven = scenario === "blocked" || scenario === "MCP server started";
      if (scenario === "MCP server started") {
        const owner = markMcpServerWrapped("started-meanwhile");
        onTestFinished(() => unmarkMcpServerWrapped("started-meanwhile", owner));
      }
      const generation = getSandboxGeneration();
      if (scenario === "reset") __resetWindowsSandboxSubstrateForTest();
      if (scenario === "relay lost") h.runtimeActive.mockReturnValue(false);
      if (scenario === "invalidated") invalidateWindowsBackendEvidence();
      if (scenario === "disabled") setShellSandboxRequestedAtBoot(false);
      const rawIpProbe = scenario === "arrived"
        ? { rawIp: "unknown", reason: "raw-ip-reachable", reachableTargets: ["udp"], udpArrival: "arrived" }
        : { rawIp: "blocked", reason: "blocked", evidenceKind: "measured", reachableTargets: [], udpArrival: "absent" };
      if (scenario === "failed") watch.resolve(Promise.reject(new Error("measurement failed")));
      else watch.resolve({ ...MXC_OK, rawIpProbe });
      await afterQueuedCallbacks();
      expect(getWindowsMxcShellEgressMeasurement()?.coverage.rawIp).toBe(proven ? "blocked" : undefined);
      if (proven || scenario === "arrived") {
        expect(getSandboxGeneration()).toBe(generation);
        expect(read()).toBe("enabled-with-recovery");
      }
    },
  );

  it.each(["cancelled", "timed out"])("joins the live boot check after a %s search and reuses only the settled receipt", async outcome => {
    const dir = mkdtempSync(join(tmpdir(), "ave-boot-edit-"));
    const sessions = new WindowsSessionRepository({ aveDir: dir, ...sessionSearchIndexPolicySource(() => false) });
    const launch = deferred<typeof MXC_OK>();
    try {
      setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
      h.detectMxc.mockResolvedValue(MXC_OK);
      h.startProbe.mockReturnValueOnce(launch.promise);
      await initSandboxGate(harness.context(true, false));
      await vi.waitFor(() => expect(h.startProbe).toHaveBeenCalledOnce());
      // Desktop boot checks stores while the shell route is still pending.
      await sessions.verifyOrRebuildSearchIndex();
      const read = createWindowsSessionSearchReader(sessions, () => ({ ok: true, options: {} }));
      const request = { query: "edited", signal: new AbortController().signal, checkSender: () => undefined };
      if (outcome === "cancelled") {
        const original = new AbortController();
        const first = read({ query: "before", signal: original.signal, checkSender: () => ({ unanswered: "busy" }) });
        original.abort();
        expect(await first).toEqual({ unanswered: "busy" });
      } else {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          const first = read(request);
          await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsShellRouteSettleWaitMs);
          expect(await first).toEqual({ unanswered: "unavailable" });
        } finally {
          vi.useRealTimers();
        }
      }
      const next = read(outcome === "cancelled" ? { ...request, intent: "join" } : request);
      launch.resolve(MXC_OK);
      const reply = await next;
      expect(typeof reply === "function" ? reply() : reply).toEqual([]);
      expect(await read({ ...request, intent: "join" })).toEqual({ deferred: true });
      expect(h.startProbe).toHaveBeenCalledOnce();
      const later = await read(request);
      expect(typeof later === "function" ? later() : later).toEqual([]);
      expect(h.startProbe).toHaveBeenCalledOnce();
      invalidateWindowsBackendEvidence();
      const rechecked = await read(request);
      expect(typeof rechecked === "function" ? rechecked() : rechecked).toEqual([]);
      expect(h.startProbe).toHaveBeenCalledTimes(2);
    } finally {
      launch.resolve(MXC_OK);
      sessions.closeSearchIndex();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["joined", "late", "concurrent", "expired", "invalidated", "relay changed"] as const)(
    "uses the complete pending boot check only on the waiting search turn (%s)", async scenario => {
      setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
      h.detectMxc.mockResolvedValue(MXC_OK);
      const launch = deferred<typeof MXC_OK>();
      h.startProbe.mockReturnValueOnce(launch.promise);
      await initSandboxGate(harness.context(true, false));
      await vi.waitFor(() => expect(h.startProbe).toHaveBeenCalledOnce());
      const policy = sessionSearchIndexPolicySource(() => false);
      const ticket = joinWindowsBootProbe();
      expect(ticket).toBeDefined();
      const ready = waitForShellRouteSettled();
      if (scenario === "invalidated") invalidateWindowsBackendEvidence();
      if (scenario === "relay changed") h.offlineConfinement.mockReturnValue(true);
      launch.resolve(MXC_OK);
      expect(await ready).toBe(true);
      if (scenario === "expired") await afterQueuedCallbacks();
      expect(joinWindowsBootProbe()).toBeUndefined();
      const pending = policy.refreshSearchIndexPolicy(scenario === "late" ? undefined : ticket);
      if (scenario === "concurrent") {
        const other = await refreshWindowsBackgroundAdmission("container");
        expect(other.isBackendOperational("container")).toBe(true);
        expect(h.startProbe).toHaveBeenCalledTimes(2);
        expect((await pending)()).toBe("inactive");
        return;
      }
      const read = await pending;
      expect(read()).toBe("enabled-with-recovery");
      const checks = scenario === "joined" ? 1 : 2;
      expect(h.startProbe).toHaveBeenCalledTimes(checks);
      await policy.refreshSearchIndexPolicy(ticket);
      expect(h.startProbe).toHaveBeenCalledTimes(checks + 1);
      expect(read()).toBe("inactive");
    },
  );

  it.each(["success", "failed", "aborted", "replaced", "changed pin"] as const)(
    "keeps the desktop usable and shell blocked during a slow inventory (%s)", async scenario => {
      setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
      const inventory = deferred<unknown>();
      const controller = new AbortController();
      h.detectMxc.mockReturnValue(inventory.promise);
      const context = harness.context(true, false);
      await initSandboxGate({ ...context, mainWindow: {} } as typeof context, controller.signal);
      expect(h.startProbe).not.toHaveBeenCalled();
      expect(isWindowsShellRoutePending()).toBe(true);
      expect(getHostShellExecutionPlan("host")).toMatchObject({ mode: "blocked", fallbackReason: "sandbox-start-pending" });
      expect(h.assertLauncherPin).toHaveBeenCalled();
      if (scenario === "aborted") controller.abort();
      if (scenario === "replaced") __resetWindowsSandboxSubstrateForTest();
      if (scenario === "changed pin") h.requireLauncher.mockReturnValue("C:/replacement.exe");
      inventory.resolve(scenario === "failed" ? MXC_OLD : MXC_OK);
      await afterQueuedCallbacks();
      if (scenario === "success") {
        await vi.waitFor(() => expect(getWindowsSandboxSubstrate()?.shells).toBe("mxc"));
        expect(h.startProbe).toHaveBeenCalledOnce();
      } else {
        expect(h.startProbe).not.toHaveBeenCalled();
        expect(getWindowsSandboxSubstrate()?.shells).not.toBe("mxc");
        if (scenario === "failed" || scenario === "changed pin") {
          expect(getWindowsSandboxSubstrate()?.mxc.state).toBe("unavailable");
        }
      }
      expect(h.detectMxc).toHaveBeenCalledOnce();
    },
  );


  it.each(["success", "aborted", "replaced", "changed pin", "failed"] as const)(
    "keeps shell admission pending until Bash qualification finishes (%s)", async scenario => {
      setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
      const resolver = await import("../../lib/shell-resolver.js");
      const qualification = deferred<void>();
      const preparing = vi.spyOn(resolver, "prepareWindowsBashAtBoot").mockReturnValueOnce(qualification.promise);
      const controller = new AbortController();
      h.detectMxc.mockResolvedValue(MXC_OK);
      try {
        await initSandboxGate(harness.context(true, false), controller.signal);
        await vi.waitFor(() => expect(preparing).toHaveBeenCalledOnce());
        expect(isWindowsShellRoutePending()).toBe(true);
        expect(getHostShellExecutionPlan("host")).toMatchObject({ mode: "blocked", fallbackReason: "sandbox-start-pending" });
        if (scenario === "aborted") controller.abort();
        if (scenario === "replaced") __resetWindowsSandboxSubstrateForTest();
        if (scenario === "changed pin") h.requireLauncher.mockReturnValue("C:/replacement.exe");
        qualification.resolve(scenario === "failed" ? (Promise.reject(new Error("qualification failed")) as never) : undefined);
        await afterQueuedCallbacks();
        if (scenario === "failed") expect(isWindowsShellRoutePending()).toBe(false);
        if (scenario === "success") expect(getWindowsSandboxSubstrate()?.shells).toBe("mxc");
        else expect(getWindowsSandboxSubstrate()?.shells).not.toBe("mxc");
        if (scenario === "changed pin" || scenario === "failed") expect(getWindowsSandboxSubstrate()?.mxc.state).toBe("unavailable");
      } finally {
        qualification.resolve();
        preparing.mockRestore();
      }
    },
  );

  it("still moves shells to the container when the extension deadline passes during Bash qualification", async () => {
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
    const resolver = await import("../../lib/shell-resolver.js");
    const qualification = deferred<void>();
    const underWay = deferred<void>();
    const preparing = vi.spyOn(resolver, "prepareWindowsBashAtBoot").mockImplementationOnce(() => { underWay.resolve(); return qualification.promise; });
    // The test ends the extension deadline itself, once the qualification is under way.
    const DEADLINE = 1_234_567;
    const expiry = vi.spyOn(TOOL_TIMEOUT_POLICY as { mxcExtensionReadinessMs: number }, "mxcExtensionReadinessMs", "get").mockReturnValue(DEADLINE);
    const expired = deferred<() => void>();
    const { setTimeout: later } = globalThis;
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number, ...args: unknown[]) => {
      if (ms === DEADLINE) expired.resolve(run);
      return later(run, ms, ...args);
    }) as typeof setTimeout);
    h.assertHolderRuntime.mockImplementation(() => {});
    h.detectMxc.mockResolvedValue(MXC_OK);
    try {
      const boot = initSandboxGate(harness.context(true, true));
      await underWay.promise;
      (await expired.promise)();
      await boot;
      expect(getWindowsSandboxSubstrate()).toMatchObject({ extensionPlan: { reason: "readiness-deadline" } });
      qualification.resolve();
      await afterQueuedCallbacks();
      expect(isWindowsShellRoutePending()).toBe(false);
      expect(getWindowsSandboxSubstrate()?.shells).toBe("mxc");
    } finally {
      timers.mockRestore();
      expiry.mockRestore();
      qualification.resolve();
      preparing.mockRestore();
    }
  });

  it("holds shells while the PowerShell start probe is checking instead of taking the approved route", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    let finishProbe!: (value: unknown) => void;
    h.startProbe.mockReturnValue(new Promise((resolve) => { finishProbe = resolve; }));

    await initSandboxGate(harness.context(true, false));

    await vi.waitFor(() => expect(h.startProbe).toHaveBeenCalledOnce());
    expect(getSandboxBootOutcome()).toMatchObject({ action: "activate", reason: "activate-windows-mxc-proxy-only" });
    expect(getWindowsSandboxSubstrate()).toMatchObject({ mxc: { state: "checking" }, shells: "approved-host", shellEgressIdentity: "shared" });
    expect(detectSandboxCapability().reason).toContain("container start check pending");
    expect(isWindowsShellRoutePending()).toBe(true);
    // A plan issued while the check runs is no route at all: no card, no host spawn, no session grant can come from it.
    expect(getHostShellExecutionPlan()).toMatchObject({ mode: "blocked", fallbackReason: "sandbox-start-pending", requiresExplicitUserApproval: false });
    expect(getHostShellExecutionPlan("host")).toMatchObject({ mode: "blocked", fallbackReason: "sandbox-start-pending" });
    const settled = waitForShellRouteSettled();

    finishProbe({ state: "available", windowsBuild: "10.0.26300.9711" });
    await expect(settled).resolves.toBe(true);
    expect(isWindowsShellRoutePending()).toBe(false);
    expect(getWindowsSandboxSubstrate()).toMatchObject({ mxc: { state: "available" }, shells: "mxc" });
    expect(detectSandboxCapability().reason).toContain("agent shell commands run in containers");
    expect(getHostShellExecutionPlan()).toMatchObject({ mode: "os-sandbox", substrate: "mxc", requiresExplicitUserApproval: false });
  });

  it("reports a status change once the start probe settles, with the settled plan already readable", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    let finishProbe!: (value: unknown) => void;
    h.startProbe.mockReturnValue(new Promise((resolve) => { finishProbe = resolve; }));

    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(h.startProbe).toHaveBeenCalledOnce());
    expect(getHostShellExecutionPlan()).toMatchObject({ mode: "blocked", fallbackReason: "sandbox-start-pending" });

    // A renderer that read the checking-phase plan learns of the settle only through this notification.
    const observed: { mxc: string | undefined; mode: string }[] = [];
    setSandboxStatusChangeListener(() => {
      observed.push({ mxc: getWindowsSandboxSubstrate()?.mxc.state, mode: getHostShellExecutionPlan().mode });
    });
    finishProbe({ state: "available", windowsBuild: "10.0.26300.9711" });

    await vi.waitFor(() => expect(observed).toContainEqual({ mxc: "available", mode: "os-sandbox" }));
    expect(observed.every((entry) => entry.mxc === "available")).toBe(true);
  });

  it.each([
    { rawIp: "blocked", reason: "blocked", evidenceKind: "measured", reachableTargets: [], udpArrival: "absent" },
    { rawIp: "blocked", reason: "blocked", evidenceKind: "structural", reachableTargets: [], udpArrival: "absent" },
    { rawIp: "unknown", reason: "raw-ip-reachable", reachableTargets: ["udp"], udpArrival: "arrived" },
    { rawIp: "unknown", reason: "ipv6-unmeasured", reachableTargets: [], udpArrival: "absent" },
  ])("publishes the start measurement with the available shell route ($reason, $evidenceKind)", async (rawIpProbe) => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    h.startProbe.mockResolvedValue({ ...MXC_OK, rawIpProbe });
    const published = new Set<NonNullable<ReturnType<typeof getWindowsSandboxSubstrate>>>();
    setSandboxStatusChangeListener(() => {
      const snapshot = getWindowsSandboxSubstrate();
      if (snapshot?.shells === "mxc") published.add(snapshot);
    });

    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()?.shells).toBe("mxc"));
    expect(h.startProbe).toHaveBeenCalledOnce();
    expect(published.size).toBe(1);
    const coverage = { dns: "host-resolver", rawIp: rawIpProbe.rawIp };
    expect(getWindowsMxcShellEgressMeasurement()).toEqual(rawIpProbe.evidenceKind === undefined
      ? undefined : { coverage, evidenceKind: rawIpProbe.evidenceKind });
    expect(getWindowsSandboxSubstrate()).not.toHaveProperty("evidenceKind");
    expect(getWindowsSandboxSubstrate()?.shellEgressProtocolCoverage).toEqual(coverage);
    expect(getHostShellExecutionPlan().egressProtocolCoverage).toEqual(coverage);
  });

  it("publishes available MXC with unknown coverage after a late successful start", async () => {
    const { probeMxcPowerShellStart } = await vi.importActual<typeof import("../../permissions/mxc-windows.js")>(
      "../../permissions/mxc-windows.js",
    );
    h.detectMxc.mockResolvedValue(MXC_OK);
    const epoch = 1_800_000_000_000;
    const run = vi.fn<import("../../permissions/mxc-windows.js").DetectMxcSupportDeps["run"]>();
    h.startProbe.mockImplementation(async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(epoch);
      try {
        run.mockImplementation(async (_file, args, timeout) => {
          if (args[0] !== "--config-base64") {
            expect(timeout).toBe(6_000);
            clock.mockReturnValue(epoch + 5_000);
            return { code: 0, stdout: "", stderr: "" };
          }
          const request: import("../../permissions/mxc-windows.js").MxcContainerRequest =
            JSON.parse(Buffer.from(args[1] ?? "", "base64").toString("utf8"));
          const wrapper = Buffer.from(request.process.commandLine.split(" ").at(-1) ?? "", "base64").toString("utf16le");
          if (wrapper.endsWith("exit 0")) return { code: 0, stdout: "", stderr: "" };
          const script = readMxcRawIpProbeScript(request.process.commandLine);
          const deadline = Number(/(\d{13}) - \[DateTimeOffset\]::UtcNow/.exec(script)?.[1]);
          const ready = epoch + 5_000 + request.process.timeout - 100;
          const exits = script.includes("if ($probeBudget -le 0) { exit 0 }") && ready >= deadline;
          return { code: exits ? 0 : 1, stdout: "", stderr: exits ? "" : "launcher timeout" };
        });
        return await probeMxcPowerShellStart({
          platform: "win32", arch: "x64", resourcePath: "C:/example/resources", windowsBuild: MXC_OK.windowsBuild,
          probeDirectory: "C:/example/scratch", systemRoot: "C:/Windows", exists: () => true, sha256: async () => "", run,
        }, async () => ({ port: 49153, url: "http://127.0.0.1:49153", close: async () => {} }));
      } finally {
        clock.mockRestore();
      }
    });

    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({
      mxc: { state: "available" }, shells: "mxc", shellEgressProtocolCoverage: { rawIp: "unknown" },
    }));
    expect(getHostShellExecutionPlan().egressProtocolCoverage).toEqual({ dns: "host-resolver", rawIp: "unknown" });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]?.[2]).toBe(60_000);
  });

  it("keeps the approved route and records the reason when PowerShell cannot start in a container", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    let finishProbe!: (value: unknown) => void;
    h.startProbe.mockReturnValue(new Promise((resolve) => { finishProbe = resolve; }));

    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(h.startProbe).toHaveBeenCalledOnce());
    expect(detectSandboxCapability().reason).toContain("container start check pending");

    finishProbe({ state: "unavailable", reason: "unverified-session", windowsBuild: "10.0.26300.9711", detail: "STATUS_DLL_INIT_FAILED" });

    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({
      mxc: { state: "unavailable", reason: "unverified-session" },
      // Proxy-only boot cannot change mode mid-session; shells require approval.
      shells: "approved-host",
    }));
    expect(getSandboxBootOutcome()).toMatchObject({
      action: "activate",
      reason: "activate-windows-mxc-proxy-only",
      dependencyErrors: [],
      causes: [],
    });
    expect(detectSandboxCapability()).toMatchObject({
      kind: "os-sandbox",
      reason: expect.stringContaining("containers unavailable; agent shell commands require host approval"),
      confines: { filesystem: false, process: false, network: false },
    });
    expect(getHostShellExecutionPlan()).toMatchObject({ mode: "plain", requiresExplicitUserApproval: true });
    expect(h.logger.warn).toHaveBeenCalledWith(
      { mxcShellState: "unavailable", mxcShellReason: "unverified-session" },
      "boot: MXC shell start probe failed in %d ms (build %s): %s",
      expect.any(Number),
      "10.0.26300.9711",
      "STATUS_DLL_INIT_FAILED",
    );
  });

  it.each([
    { path: "measured start", listenerAvailable: true, rejects: false },
    { path: "measured start", listenerAvailable: true, rejects: true },
    { path: "plain start", listenerAvailable: false, rejects: false },
    { path: "plain start", listenerAvailable: false, rejects: true },
  ])("keeps launch diagnostics out of the file log for $path (rejects=$rejects)", async ({ listenerAvailable, rejects }) => {
    const { probeMxcPowerShellStart } = await vi.importActual<typeof import("../../permissions/mxc-windows.js")>("../../permissions/mxc-windows.js");
    const { closeFileLogSink, createLogger, initFileLogSink } = await vi.importActual<typeof import("../../lib/logger.js")>("../../lib/logger.js");
    const dir = await mkdtemp(join(tmpdir(), "mxc-start-log-"));
    try {
      const sink = initFileLogSink({ dir });
      if (!sink) throw new Error("Missing file log sink");
      const fileLogger = createLogger("sandbox-init");
      h.logger.warn.mockImplementation((...args) => Reflect.apply(fileLogger.warn, fileLogger, args));
      h.detectMxc.mockResolvedValue(MXC_OK);
      const address = "192.168.111.29";
      const sid = "S-1-15-3-7";
      h.startProbe.mockImplementation(() => probeMxcPowerShellStart({
        platform: "win32", arch: "x64", resourcePath: "C:/example/resources", windowsBuild: MXC_OK.windowsBuild,
        probeDirectory: "C:/example/scratch", systemRoot: "C:/Windows", exists: () => true, sha256: async () => "",
        run: async (_file, args) => {
          if (args[0] !== "--config-base64") return { code: 0, stdout: "", stderr: "" };
          if (rejects) throw new Error(`Launch rejected at ${address} for ${sid}`);
          return { code: 1, stdout: `Profile ${sid}`, stderr: `STATUS_DLL_INIT_FAILED at ${address}` };
        },
      }, async () => {
        if (!listenerAvailable) throw new Error("Listener unavailable");
        return { port: 49153, url: "http://127.0.0.1:49153", close: async () => {} };
      }));

      await initSandboxGate(harness.context(true, false));
      await vi.waitFor(async () => {
        const log = await readFile(sink.currentFile, "utf8");
        expect(log).toContain("boot: MXC shell start probe failed");
        expect(log).not.toContain(address);
        expect(log).not.toContain(sid);
        expect(log).toContain(rejects ? "launch-rejected" : "STATUS_DLL_INIT_FAILED");
      });
      expect(getWindowsSandboxSubstrate()).toMatchObject({
        mxc: { state: "unavailable", reason: rejects ? "powershell-start-failed" : "unverified-session" },
        shells: "approved-host",
      });
    } finally {
      h.logger.warn.mockReset();
      closeFileLogSink();
      await cleanupTmpDir(dir);
    }
  });

  it("drops a probe result that arrives after the record was replaced", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    let finishProbe!: (value: unknown) => void;
    h.startProbe.mockReturnValue(new Promise((resolve) => { finishProbe = resolve; }));

    await initSandboxGate(harness.context(true, false));
    __resetWindowsSandboxSubstrateForTest();
    finishProbe({ state: "available", windowsBuild: "10.0.26300.9711" });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(getWindowsSandboxSubstrate()).toBeNull();
  });
});

describe("Windows holder runtime at boot", () => {
  it.each(["current", "lost"] as const)("scopes a holder digest mismatch with workers off and shared root %s", async root => {
    const { assertExtensionStartAllowed, probeExtensionStart } = await vi.importActual<typeof import("../../permissions/os-sandbox.js")>("../../permissions/os-sandbox.js");
    const { __resetExtensionStartsForTest, runExtensionStart, setExtensionStartAsker } = await import("../../permissions/extension-start-consent.js");
    const probe = deferred<Awaited<ReturnType<typeof import("../../permissions/mxc-windows.js").probeHostMxcPowerShellStart>>>();
    h.assertHolderRuntime.mockImplementation(() => { throw new Error("Windows job launcher digest mismatch"); });
    h.detectMxc.mockResolvedValue(MXC_OK);
    h.startProbe.mockReturnValue(probe.promise);
    const ask = vi.fn();
    setExtensionStartAsker({ ask, notify: vi.fn() });
    try {
      await initSandboxGate(harness.context(true, false));
      expect(h.assertHolderRuntime).toHaveBeenCalledOnce();
      const commit = (kind: "plugin-child" | "worker" | "mcp-stdio") => runExtensionStart(
        { key: `${kind}:example`, kind, label: "example" }, { sessionId: "example", attended: true }, async authority => {
          assertExtensionStartAllowed({ ...(kind === "worker" ? { holder: "worker" as const } : {}),
            start: { key: `${kind}:example`, identity: "fixture definition", authority, spend: true } });
          return "created";
        },
      );
      expect.soft(getWindowsSandboxSubstrate()?.extensionPlan).toMatchObject({ readiness: "off" });
      probe.resolve(root === "lost" ? { state: "unavailable", reason: "runtime-root-unproved", detail: "root changed", windowsBuild: null }
        : { state: "available", windowsBuild: null });
      await vi.waitFor(() => expect(getWindowsSandboxSubstrate()?.mxc.state).toBe(root === "lost" ? "unavailable" : "available"));
      for (const kind of ["plugin-child", "worker", "mcp-stdio"] as const) {
        if (root === "lost") await expect(commit(kind)).rejects.toMatchObject({ code: "extension-readiness-refused" });
        else await expect(commit(kind)).resolves.toBe("created");
      }
      expect(probeExtensionStart()).toBe(root === "lost" ? "refused" : "confined");
      expect(ask).not.toHaveBeenCalled();
    } finally {
      __resetExtensionStartsForTest();
    }
  });

  it("rejects extension consent when the launcher changes during the prerequisites probe", async () => {
    const { MxcLauncherIntegrityError } = await import("../../permissions/mxc-windows.js");
    const { probeExtensionStart } = await vi.importActual<typeof import("../../permissions/os-sandbox.js")>("../../permissions/os-sandbox.js");
    h.detectMxc.mockImplementation(async () => {
      h.requireLauncher.mockReturnValue("replacement");
      return detectMxcPrerequisites({
        platform: "win32", arch: "x64", resourcePath: "C:/example/resources",
        windowsBuild: "10.0.26300.9711", exists: () => true, sha256: async () => pinnedWxcExecSha256("x64") ?? "",
        probeDirectory: "C:/example/probe", systemRoot: "C:/Windows",
        run: async () => { throw new MxcLauncherIntegrityError("Contained shell launcher changed before spawn"); },
      });
    });
    await initSandboxGate(harness.context(false, true));
    expect(getWindowsSandboxSubstrate()).toMatchObject({
      mxc: { state: "unavailable", reason: "launcher-mismatch" },
      extensionPlan: { selectedBackend: "none", readiness: "rejected", reason: "request-rejected" },
    });
    expect(probeExtensionStart()).toBe("refused");
    expect(h.startProbe).not.toHaveBeenCalled();
  });




  it("keeps the host's own reason, so each start asks, when the host has no container backend", async () => {
    h.assertHolderRuntime.mockImplementation(() => {});
    h.detectMxc.mockResolvedValue(NO_CONTAINER);
    await initSandboxGate(harness.context(false, true));
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({
      extensions: "none", extensionPlan: { selectedBackend: "none", readiness: "unavailable", reason: "container-unavailable" },
    }));
  });

  it("holds a requested extension for per-start consent when no launcher was established at boot", async () => {
    const { assertExtensionStartAllowed, probeExtensionStart } = await vi.importActual<typeof import("../../permissions/os-sandbox.js")>("../../permissions/os-sandbox.js");
    const { answerEachStart, FIXTURE_START_IDENTITY } = await import("../../__tests__/support/approved-extension-start.js");
    const { __resetExtensionStartsForTest, runExtensionStart, setExtensionStartAsker } = await import("../../permissions/extension-start-consent.js");
    h.requireLauncher.mockImplementation(() => { throw new Error("launcher missing"); });
    h.detectMxc.mockResolvedValue({ ...MXC_OLD, reason: "binary-missing" });
    await initSandboxGate(harness.context(false, true));
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
    expect(getWindowsSandboxSubstrate()).toMatchObject({
      extensionPlan: { selectedBackend: "none", readiness: "unavailable", reason: "binary-missing" },
    });
    expect(probeExtensionStart()).toBe("no-backend");
    expect(h.startProbe).not.toHaveBeenCalled();
    const ask = vi.fn(answerEachStart(() => "yes"));
    setExtensionStartAsker({ ask, notify: () => {} });
    try {
      const pending = { key: "plugin-child:example", kind: "plugin-child" as const, label: "example" };
      await expect(runExtensionStart(pending, { sessionId: "example", attended: true }, async authority => {
        assertExtensionStartAllowed({ start: { key: pending.key, identity: FIXTURE_START_IDENTITY, authority, spend: true } });
        return "created";
      })).resolves.toBe("created");
      expect(ask).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ cause: "no-backend" })], expect.anything());
    } finally {
      __resetExtensionStartsForTest();
    }
  });


  it("selects verified extension containers without consulting residual account readiness", async () => {
    h.assertHolderRuntime.mockImplementation(() => {});
    h.detectMxc.mockResolvedValue(MXC_OK);
    await initSandboxGate(harness.context(false, true));
    expect(h.checkDeps).not.toHaveBeenCalled();
    expect(h.initialize).toHaveBeenCalledOnce();
    expect(h.initialize.mock.calls[0]?.[0]).toHaveProperty("windows.externalConfinement", true);
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({
      extensions: "mxc", extensionPlan: { selectedBackend: "mxc", readiness: "ready" },
    }));
  });

  it.each([
    { phase: "root setup", attended: true },
    { phase: "root setup", attended: false },
    { phase: "shared probe", attended: true },
    { phase: "shared probe", attended: false },
  ])("rejects extension starts on root proof loss during $phase (attended: $attended)", async ({ phase, attended }) => {
    const { assertExtensionStartAllowed } = await vi.importActual<typeof import("../../permissions/os-sandbox.js")>("../../permissions/os-sandbox.js");
    const { answerEachStart, FIXTURE_START_IDENTITY } = await import("../../__tests__/support/approved-extension-start.js");
    const { __resetExtensionStartsForTest, runExtensionStart, setExtensionStartAsker } = await import("../../permissions/extension-start-consent.js");
    h.assertHolderRuntime.mockImplementation(() => {});
    h.detectMxc.mockResolvedValue(MXC_OK);
    if (phase === "root setup") {
      h.establishHomesError = new Error("root was replaced during HOME setup");
      h.proveRoot.mockImplementation(() => { throw new Error("Previously proved root was lost"); });
    }
    else h.startProbe.mockResolvedValue({ state: "unavailable", reason: "runtime-root-unproved", detail: "root changed", windowsBuild: null });
    const asker = { ask: vi.fn(answerEachStart(() => "no")), notify: vi.fn() };
    const launch = vi.fn();
    setExtensionStartAsker(asker);
    try {
      await initSandboxGate(harness.context(false, true));
      expect.soft(getWindowsSandboxSubstrate()).toMatchObject({
        mxc: { state: "unavailable", reason: "runtime-root-unproved" },
        extensionPlan: { selectedBackend: "none", readiness: "rejected", reason: "request-rejected" },
      });
      const pending = { key: "plugin-child:example", kind: "plugin-child" as const, label: "example" };
      await expect.soft(runExtensionStart(pending, { sessionId: "example", attended }, async authority => {
        assertExtensionStartAllowed({ start: { key: pending.key, identity: FIXTURE_START_IDENTITY, authority, spend: true } });
        launch();
      })).rejects.toMatchObject({ code: "extension-readiness-refused" });
      expect(asker.ask).not.toHaveBeenCalled();
      expect(asker.notify).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
    } finally {
      __resetExtensionStartsForTest();
    }
  });

  const SHARED_LOSS = [
    { reason: "unverified-session", detail: "STATUS_DLL_INIT_FAILED" },
    { reason: "powershell-start-failed", detail: "base-container-start-failed" },
  ] as const;
  const POWERSHELL_ONLY = [
    { reason: "powershell-start-failed", detail: "nonzero-exit" },
    { reason: "powershell-start-failed", detail: "startup-deadline" },
    { reason: "powershell-start-failed", detail: "launch-rejected" },
  ] as const;
  const failedStart = (failure: { reason: string; detail: string }) => ({ state: "unavailable", windowsBuild: "10.0.26300.9711", ...failure });

  it.each(SHARED_LOSS.flatMap(failure => [true, false].map(shells => ({ ...failure, shells }))))(
    "settles a shared container loss ($reason, $detail) to the per-start ask before boot completes (shells: $shells)",
    async ({ reason, detail, shells }) => {
      h.assertHolderRuntime.mockImplementation(() => {});
      h.detectMxc.mockResolvedValue(MXC_OK);
      h.startProbe.mockResolvedValue(failedStart({ reason, detail }));
      await initSandboxGate(harness.context(shells, true));
      expect(h.startProbe).toHaveBeenCalledOnce();
      expect(getWindowsSandboxSubstrate()).toMatchObject({
        mxc: { state: "unavailable", reason },
        extensions: "none", extensionPlan: { selectedBackend: "none", readiness: "unavailable", reason },
      });
    },
  );

  it.each(POWERSHELL_ONLY.flatMap(failure => [true, false].map(shells => ({ ...failure, shells }))))(
    "keeps the proven extension route ready when only PowerShell failed ($detail, shells: $shells)",
    async ({ reason, detail, shells }) => {
      h.assertHolderRuntime.mockImplementation(() => {});
      h.detectMxc.mockResolvedValue(MXC_OK);
      h.startProbe.mockResolvedValue(failedStart({ reason, detail }));
      await initSandboxGate(harness.context(shells, true));
      expect(getWindowsSandboxSubstrate()).toMatchObject({
        mxc: { state: "unavailable", reason },
        extensions: "mxc", extensionPlan: { selectedBackend: "mxc", readiness: "ready" },
      });
    },
  );

  it("leaves verified extensions without a backend after shared container loss", async () => {
    h.assertHolderRuntime.mockImplementation(() => {});
    h.detectMxc.mockResolvedValue(MXC_OK);
    h.startProbe.mockResolvedValue(failedStart(SHARED_LOSS[0]));
    await initSandboxGate(harness.context(false, true));
    expect(getWindowsSandboxSubstrate()).toMatchObject({
      extensions: "none", extensionPlan: { selectedBackend: "none", readiness: "unavailable", reason: "unverified-session" },
    });
  });

  it("holds the extension route checking until the start probe settles, and boot waits for it", async () => {
    h.assertHolderRuntime.mockImplementation(() => {});
    h.detectMxc.mockResolvedValue(MXC_OK);
    const probe = deferred<unknown>();
    h.startProbe.mockReturnValue(probe.promise);
    let booted = false;
    const boot = initSandboxGate(harness.context(false, true)).then(() => { booted = true; });
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({
      extensions: "none", extensionPlan: { selectedBackend: "none", readiness: "checking" },
    }));
    expect(booted).toBe(false);
    probe.resolve(MXC_OK);
    await boot;
    expect(getWindowsSandboxSubstrate()).toMatchObject({ extensions: "mxc", extensionPlan: { readiness: "ready" } });
  });

  it.each([false, true])("degrades boot when its relay session has stopped (root proof lost: %s)", async (rootUnproved) => {
    h.assertHolderRuntime.mockImplementation(() => {});
    h.detectMxc.mockResolvedValue(MXC_OK);
    const relay = vi.fn().mockReturnValue(true);
    h.initialize.mockResolvedValue({ isCurrent: relay });
    const probe = deferred<unknown>();
    h.startProbe.mockReturnValue(probe.promise);
    const boot = initSandboxGate(harness.context(true, true));
    await vi.waitFor(() => expect(h.startProbe).toHaveBeenCalledOnce());
    relay.mockReturnValue(false);
    probe.resolve(rootUnproved
      ? { state: "unavailable", reason: "runtime-root-unproved", detail: "root changed", windowsBuild: null }
      : MXC_OK);
    await boot;
    expect(getWindowsSandboxSubstrate()).toMatchObject({
      mxc: { state: "unavailable", reason: rootUnproved ? "runtime-root-unproved" : "probe-failed" },
      shells: "none", extensions: "none",
      extensionPlan: { selectedBackend: "none", ...(rootUnproved
        ? { readiness: "rejected", reason: "request-rejected" }
        : { readiness: "unavailable", reason: "runtime-unavailable" }) },
    });
    expect.soft(getSandboxBootOutcome()).toMatchObject({
      action: "degrade", reason: "degrade-windows-init-failed", causes: ["init-failed"],
      dependencyErrors: ["Windows sandbox relay stopped during initialization"],
    });
    expect(detectSandboxCapability()).toMatchObject({ kind: "none" });
  });

  describe("when the container probe answers after the extension deadline", () => {
    const bootPastDeadline = async (signal?: AbortSignal) => {
      h.assertHolderRuntime.mockImplementation(() => {});
      h.detectMxc.mockResolvedValue(MXC_OK);
      const probe = deferred<unknown>();
      h.startProbe.mockReturnValue(probe.promise);
      const policy = TOOL_TIMEOUT_POLICY as { mxcExtensionReadinessMs: number };
      const deadline = policy.mxcExtensionReadinessMs;
      policy.mxcExtensionReadinessMs = 20;
      try {
        await initSandboxGate(harness.context(false, true), signal);
      } finally { policy.mxcExtensionReadinessMs = deadline; }
      expect(getWindowsSandboxSubstrate()).toMatchObject({
        extensions: "none", extensionPlan: { selectedBackend: "none", readiness: "unavailable", reason: "readiness-deadline" },
      });
      expect(getWindowsHolderBackendPlan()).toBeUndefined();
      return probe;
    };

    it("isolates the starts that follow, also one a person had allowed without isolation", async () => {
      const { assertExtensionStartAllowed, probeExtensionStart } = await vi.importActual<typeof import("../../permissions/os-sandbox.js")>("../../permissions/os-sandbox.js");
      setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: tmpdir(), sid: "S-1-5-21-1000" });
      const probe = await bootPastDeadline();
      const cause = probeExtensionStart();
      expect(cause).toBe("readiness-deadline");
      const allowed = { key: "mcp-stdio:late", identity: "late" };
      const start = { ...allowed, authority: grantInstalledStart(allowed, cause) };
      expect(() => assertExtensionStartAllowed({ start })).not.toThrow();
      const ask = vi.fn<ExtensionStartAsker["ask"]>();
      setExtensionStartAsker({ ask, notify: vi.fn() });
      onTestFinished(__resetExtensionStartsForTest);
      const isolated = vi.fn();
      // The container entry passes the gate again; the ordinary one is still refused there.
      const waits = (key: string, entry: { backend: "mxc" } | undefined) => deferExtensionStart({
        key, identity: key, kind: "mcp-stdio", label: key, cause: "readiness-deadline", recheck: () => probeExtensionStart(),
        retry: async () => { assertExtensionStartAllowed(entry); isolated(key); },
      });
      waits("mcp-stdio:container", { backend: "mxc" });
      waits("mcp-stdio:ordinary", undefined);

      probe.resolve(MXC_OK);
      await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({
        mxc: { state: "available" }, extensions: "mxc", extensionPlan: { selectedBackend: "mxc", readiness: "ready" },
      }));
      expect(getWindowsHolderBackendPlan()).toMatchObject({ selectedBackend: "mxc", readiness: "ready" });
      expect(probeExtensionStart()).toBe("confined");
      expect(() => assertExtensionStartAllowed({ start })).toThrow(MxcNativeEntryRequiredError);
      expect(() => assertExtensionStartAllowed({ backend: "mxc" })).not.toThrow();
      await settlePendingExtensionStarts({ sessionId: "s", attended: true });
      expect(isolated.mock.calls).toEqual([["mcp-stdio:container"]]);
      expect(ask).not.toHaveBeenCalled();
      expect(h.startProbe).toHaveBeenCalledOnce();
    });

    it.each(["the app quits", "the relay changes", "the launcher changes", "another boot owns the route"] as const)("isolates nothing when %s meanwhile", async (change) => {
      const relay = vi.fn().mockReturnValue(true);
      h.initialize.mockResolvedValue({ isCurrent: relay });
      const quit = new AbortController();
      const probe = await bootPastDeadline(quit.signal);
      if (change === "the app quits") quit.abort();
      if (change === "the relay changes") relay.mockReturnValue(false);
      if (change === "the launcher changes") h.requireLauncher.mockReturnValue("C:/replacement.exe");
      if (change === "another boot owns the route") __resetWindowsSandboxSubstrateForTest();
      probe.resolve(MXC_OK);
      await afterQueuedCallbacks();
      expect(getWindowsSandboxSubstrate()?.extensions).not.toBe("mxc");
      expect(getWindowsSandboxSubstrate()?.extensionPlan?.readiness).not.toBe("ready");
      expect(getWindowsHolderBackendPlan()).toBeUndefined();
    });
  });
});

describe("boot messages follow the effective plan", () => {
  const initLabel = () => h.logger.info.mock.calls.find(call => String(call[0]).includes("OS tool sandbox initialized"))?.[2];
  it.each([[false, "proxy only"], [true, "proxy only, shells in MXC"]] as const)(
    "names the proxy-only backend by the shells it serves (shells: %s)", async (shells, label) => {
      h.assertHolderRuntime.mockImplementation(() => {});
      h.detectMxc.mockResolvedValue(MXC_OK);
      await initSandboxGate(harness.context(shells, true));
      expect(initLabel()).toBe(label);
    });

  it("names the approved host route, not containers, when the start check lost the container substrate", async () => {
    h.assertHolderRuntime.mockImplementation(() => {});
    h.detectMxc.mockResolvedValue(MXC_OK);
    h.startProbe.mockResolvedValue({ state: "unavailable", reason: "unverified-session", detail: "STATUS_DLL_INIT_FAILED", windowsBuild: "10.0.26300.9711" });
    await initSandboxGate(harness.context(true, true));
    expect(getWindowsSandboxSubstrate()).toMatchObject({ shells: "approved-host" });
    expect(initLabel()).toBe("proxy only, shells on the approved host route");
  });

});

describe("one start probe owner per boot", () => {
  it("settles the shell route after an equivalent republish mid-flight, with one probe and no stranded checking", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    const probe = deferred<unknown>();
    h.startProbe.mockReturnValue(probe.promise);
    let finishStamp!: (result: { status: "ready" }) => void;
    h.initialize.mockResolvedValue({ windowsIsolation: new Promise(resolve => { finishStamp = resolve; }), isCurrent: () => true });
    await initSandboxGate(harness.context(true, true));
    finishStamp({ status: "ready" });
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ mxc: { state: "checking" }, extensions: "none" }));
    probe.resolve(MXC_OK);
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({
      mxc: { state: "available" }, shells: "mxc", extensions: "none",
      extensionPlan: { readiness: "unavailable", reason: "runtime-unavailable" },
    }));
    expect(h.startProbe).toHaveBeenCalledOnce();
    expect(getWindowsSandboxSubstrate()?.extensionPlan?.readiness).not.toBe("checking");
  });

  it("discards a late result once another boot replaced the route", async () => {
    h.detectMxc.mockResolvedValue(MXC_OK);
    const first = deferred<unknown>();
    h.startProbe.mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ state: "unavailable", reason: "powershell-start-failed", detail: "nonzero-exit", windowsBuild: "10.0.26300.9711" });
    await initSandboxGate(harness.context(true, false));
    await initSandboxGate(harness.context(true, false));
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ mxc: { state: "unavailable", reason: "powershell-start-failed" } }));
    const replaced = getWindowsSandboxSubstrate();
    first.resolve(MXC_OK);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(getWindowsSandboxSubstrate()).toBe(replaced);
  });

  it.each(["resolves", "times out"] as const)("keeps a newer boot's route when a superseded boot's pending extension check %s", async (ending) => {
    h.assertHolderRuntime.mockImplementation(() => {});
    h.detectMxc.mockResolvedValue(MXC_OK);
    const first = deferred<unknown>();
    h.startProbe.mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ state: "unavailable", reason: "powershell-start-failed", detail: "nonzero-exit", windowsBuild: "10.0.26300.9711" });
    const policy = TOOL_TIMEOUT_POLICY as { mxcExtensionReadinessMs: number };
    const deadline = policy.mxcExtensionReadinessMs;
    policy.mxcExtensionReadinessMs = ending === "times out" ? 200 : 60_000;
    try {
      const older = initSandboxGate(harness.context(true, true));
      await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ extensionPlan: { readiness: "checking" } }));
      await initSandboxGate(harness.context(true, true));
      await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ mxc: { state: "unavailable", reason: "powershell-start-failed" } }));
      const newer = getWindowsSandboxSubstrate();
      if (ending === "resolves") first.resolve(MXC_OK);
      await older;
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(getWindowsSandboxSubstrate()).toBe(newer);
    } finally { policy.mxcExtensionReadinessMs = deadline; }
  });

  it("settles a pending extension check exactly once when the deadline republish preceded the probe", async () => {
    h.assertHolderRuntime.mockImplementation(() => {});
    h.detectMxc.mockResolvedValue(MXC_OK);
    const probe = deferred<unknown>();
    h.startProbe.mockReturnValue(probe.promise);
    const policy = TOOL_TIMEOUT_POLICY as { mxcExtensionReadinessMs: number };
    const deadline = policy.mxcExtensionReadinessMs;
    policy.mxcExtensionReadinessMs = 20;
    try {
      await initSandboxGate(harness.context(true, true));
    } finally { policy.mxcExtensionReadinessMs = deadline; }
    probe.resolve({ state: "unavailable", reason: "unverified-session", detail: "STATUS_DLL_INIT_FAILED", windowsBuild: "10.0.26300.9711" });
    await vi.waitFor(() => expect(getWindowsSandboxSubstrate()).toMatchObject({ mxc: { state: "unavailable", reason: "unverified-session" } }));
    expect(getWindowsSandboxSubstrate()).toMatchObject({ shells: "approved-host", extensionPlan: { readiness: "unavailable", reason: "readiness-deadline" } });
    expect(h.startProbe).toHaveBeenCalledOnce();
  });
});
