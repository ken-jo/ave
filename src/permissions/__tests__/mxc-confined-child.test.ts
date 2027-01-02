import { invalidateWindowsBackendEvidence } from "../windows-confinement-evidence.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../windows-extension-start-integrity.js", async original => ({
  ...await original<typeof import("../windows-extension-start-integrity.js")>(),
  assertWindowsExtensionStartIntegrity: () => {},
  commitWindowsExtensionStart: (spend: () => unknown) => spend(),
}));
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { PassThrough } from "node:stream";
import { build } from "esbuild";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { declaredHostDirectoryFloorPierces } from "../../plugins/sandbox-authority.js";
import { nativePluginLaunch } from "../../__tests__/support/mxc-plugin-launch.js";
import { mxcFixtureImageIdentity } from "../../__tests__/support/mxc-supervisor.js";
import { SYNTHETIC_MXC_STAGING_PARENT } from "../../__tests__/support/mxc-staging-parent.js";
import { spawnMxcPluginChild } from "../../plugins/isolation/mxc-plugin-child.js";
import { createOutOfProcessPluginFactory } from "../../plugins/isolation/out-of-process-plugin.js";
import { createNoopHostApiForTests } from "../../plugins/runtime.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import * as aveHome from "../../shared/ave-home.js";
import { PluginDirectoryReadGrantError } from "../plugin-directory-read-grant-types.js";
import { liveEgressInvocationCount } from "../egress-invocations.js";
import * as proxyListener from "../egress-invocation-listener.js";
import * as egressRelay from "../egress-relay/relay.js";
import { MxcIntegrityError } from "../../../scripts/lib/mxc-sdk-integrity.mjs";
import { MxcCapabilityUnavailableError, MxcImagePathUnverifiedError, MxcNativeEntryRequiredError, MxcProcessCleanupError, MxcProtectedNameLimitationError, MxcSharedNameError, MxcWritableDenyAncestorError, WorkerTransportUnsupportedError } from "../mxc-extension-errors.js";
import { mxcRequestDigest, type MxcExtensionStartEvidence } from "../mxc-extension-protocol.js";
import { assertMxcNoWritableDenyAncestorExposure } from "../mxc-ranked-holder-filesystem.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { parseMxcHolderCommand } from "../mxc-holder-command.js";
import { drainMxcHolderLifetimes } from "../mxc-holder-lifetime.js";
import { planWindowsExtensionHolder } from "../mxc-extension-readiness.js";
import { buildPolicyModel, policyFloorRow, policyGrantRow, requiredWriteDenyRow } from "../policy-model.js";
import { mxcPolicyModel as buildFixturePolicy } from "../../__tests__/support/mxc-policy-rows.js";
import { createWindowsPinScope } from "../../shared/windows-boot-path-facts.js";
import * as pathFacts from "../../shared/windows-boot-path-facts.js";
import * as localFacts from "../../shared/windows-paths/local-facts.js";
import type { GrantObservation } from "../../__tests__/support/windows-path-facts-job.js";
import * as pathFactsJob from "../../main/windows-paths/path-facts-job.js";
import * as runtimePaths from "../../main/runtime-paths.js";
import { decisionMemo } from "../../shared/local-path-io.js";
import { resolveHostProgram } from "../../shared/host-program-path.js";
import { t } from "../../i18n/index.js";
import { configureHostResources } from "../../main/host-resources.js";
import { configureWindowsExtensionDesktop, runWithWindowsExtensionDesktopOwner, startWindowsExtension } from "../windows-extension-launch.js";
import { openWindowsExtensionAttempt, windowsExtensionKey } from "../windows-extension-lifecycle.js";
import { setExtensionStartAsker, type ExtensionStartAsker } from "../extension-start-consent.js";
import { buildPolicy, governanceWithPolicy, stdioApproval } from "../../mcp/__tests__/test-helpers.js";
import { McpClient } from "../../mcp/mcp-client.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { turnExtensionPolicyContext, type TurnExtensionPolicy } from "../../shared/turn-extension-policy.js";
import { ToolRegistry } from "../../tools/registry.js";
import type { spawnMxcBundledHolder } from "../../sandbox/wrap-bundled-command.js";
import { runOneHookScript } from "../../hooks/script-hook-runner.js";

import { mxcHeldImageIdentity } from "../mxc-held-image-identity.js";

const FIXTURE_RESOURCES = join(process.cwd(), "fixture-ave", "resources");
const BOOTSTRAP = "C:\\host\\resources\\windows-job\\x64\\ave-job.exe";

function mxcPolicyModel(lists: Parameters<typeof buildFixturePolicy>[0]) {
  return buildFixturePolicy({ ...lists, allowRead: [...new Set([...lists.allowRead ?? [], BOOTSTRAP])] });
}
const PREFLIGHT_PROTECTED_NAME = "D:\\work\\.ave\\commands";

const state = vi.hoisted(() => ({
  verifyBootstrap: vi.fn(),
  bootstrapReadPath: undefined as string | undefined,
  plan: { selectedBackend: "mxc", readiness: "ready" },
  realPlan: false,
  executableStamp: 1n,
  onExecutableStat: undefined as (() => void) | undefined,
  executableMtime: 1n,
  // Synthetic junctions (lexical prefix -> target) and not-yet-created paths for canonical spelling.
  junctions: new Map<string, string>(),
  replacedPaths: new Set<string>(),
  nativeRoot: undefined as string | undefined,
  missing: new Set<string>(),
  resolveSupervisor: vi.fn(),
  supervisorStateObstructed: false,
  supervisorArtifactMissing: false,
  assertManagedAdmissionOpen: vi.fn<(label: string) => void>(),
  assertHolderAdmissionOpen: vi.fn<() => void>(),
  useRealConsent: false,
  spawnBundledHolder: vi.fn(),
  spawnPluginChild: vi.fn(),
  startHostJob: vi.fn(),
  spawn: vi.fn(), close: vi.fn(), admit: vi.fn(), validate: vi.fn(), allowed: vi.fn(), lease: vi.fn(),
  pierceNotices: vi.fn(() => []),
  // The runtime root start-up proved, or the refusal of one that was not.
  startRoot: vi.fn((): string => "C:\\ave-cache\\mxc-runtime"),
  // Stands for the issued-HOME identity check (its own suite runs it on real directories): the launch's HOME itself.
  issuedHome: vi.fn((cwd: string, home: string | undefined): boolean => cwd === home),
  homeInPlace: vi.fn((_home: string | undefined): void => undefined),
  // One observation of the issuance a start holds (its own suite runs it on real directories): by default live, by its
  // own name; undefined stands for a HOME never issued.
  liveHome: vi.fn((issued: { readonly home: string } | undefined): string | undefined => issued?.home),
  // Each backend's declared state: by default the runtime root alone.
  declared: vi.fn((): { path: string; stateClass: "container-runtime" }[] =>
    [{ path: "C:\\ave-cache\\mxc-runtime", stateClass: "container-runtime" }]),
}));
vi.mock("../mxc-runtime-root.js", async (original) => ({
  ...await original<typeof import("../mxc-runtime-root.js")>(), requireMxcContainerStartRoot: () => state.startRoot(),
  mxcStagingParent: () => SYNTHETIC_MXC_STAGING_PARENT,
}));
vi.mock("../confinement-state-paths.js", async (original) => ({
  ...await original<typeof import("../confinement-state-paths.js")>(), declaredConfinementStatePaths: () => state.declared(),
}));
vi.mock("../sandbox-home-registry.js", async (original) => ({
  ...await original<typeof import("../sandbox-home-registry.js")>(),
  isIssuedContainerHome: (cwd: string, home: string | undefined) => state.issuedHome(cwd, home),
  assertIssuedContainerHomeInPlace: (home: string | undefined) => state.homeInPlace(home),
  issuedContainerHome: (home: string | undefined) => home === undefined ? undefined : { home },
  heldIssuedContainerHome: (issued: { readonly home: string } | undefined) => state.liveHome(issued),
}));
vi.mock("../os-sandbox.js", async (original) => ({
  ...await original<typeof import("../os-sandbox.js")>(),
  assertExtensionStartAllowed: () => state.allowed(),
  admitMxcExtensionFilesystem: (...args: unknown[]) => ({ configuredWriteDenies: [], ...state.admit(...args) }),
  runWithSandboxWritePreflight: async (_signal: AbortSignal | undefined, compose: () => unknown) => compose(),
  userDenyInsidePierceNotices: state.pierceNotices,
  getDefaultSensitiveReadDenyPaths: () => ["C:\\private"], getDefaultSensitiveWriteDenyEntries: () => ["D:\\work\\.git"],
  getUserReadDenies: () => [], getUserWriteDenies: () => [], userReadDenyCovering: () => () => undefined,
  appOwnedSandboxHomeRoot: () => "C:\\ave\\sandbox\\home", appOwnedSandboxTempRoot: () => "C:\\ave\\sandbox\\temp",
  appOwnedTerminalHandoffRoot: () => "C:\\ave\\sandbox\\handoff",
}));
vi.mock("../../sandbox/wrap-bundled-command.js", async (original) => ({
  ...await original<typeof import("../../sandbox/wrap-bundled-command.js")>(),
  isMxcExtensionBackendSelected: () => state.plan.selectedBackend === "mxc",
  spawnMxcBundledHolder: (...args: unknown[]) => state.spawnBundledHolder(...args),
}));
vi.mock("../../plugins/isolation/mxc-plugin-child.js", async original => {
  const actual = await original<typeof import("../../plugins/isolation/mxc-plugin-child.js")>();
  return { ...actual, spawnMxcPluginChild: (...args: Parameters<typeof actual.spawnMxcPluginChild>) =>
    state.spawnPluginChild.getMockImplementation() ? state.spawnPluginChild(...args) : actual.spawnMxcPluginChild(...args) };
});
vi.mock("../sandbox-capability.js", async (original) => {
  const actual = await original<typeof import("../sandbox-capability.js")>();
  return { ...actual, getExtensionBackendPlan: () => state.realPlan ? actual.getExtensionBackendPlan() : state.plan,
  };
});
vi.mock("../egress-host-listener.js", () => ({ openMxcEgressLease: (...args: unknown[]) => state.lease(...args) }));
vi.mock("../../main/windows-paths/path-facts-job.js", async () => ({
  ...await import("../../__tests__/support/windows-path-facts-job.js"),
}));
vi.mock("../mxc-holder-bootstrap.js", async (original) => ({
  ...await original<typeof import("../mxc-holder-bootstrap.js")>(),
  resolveMxcHolderBootstrap: () => {
    state.verifyBootstrap();
    return { path: BOOTSTRAP, sha256: "a".repeat(64) };
  },
  assertMxcBootstrapDigest: () => {},
}));

it.each([
  { scenario: "digest mismatch", digest: "a".repeat(64) },
  { scenario: "missing record entry", digest: undefined },
])("refuses a tampered or uncertified ave-job.exe ($scenario) without creating a child", async ({ digest }) => {
  const { getConfiguredHostResources } = await import("../../main/host-resources.js");
  const previous = getConfiguredHostResources();
  const bootstrap = await vi.importActual<typeof import("../mxc-holder-bootstrap.js")>("../mxc-holder-bootstrap.js");
  vi.stubGlobal("__AVE_WINDOWS_JOB_SHA256__", digest);
  configureHostResources({ resourcePath: FIXTURE_RESOURCES, isPackaged: true });
  try {
    state.bootstrapReadPath = win32.join(FIXTURE_RESOURCES, "windows-job", process.arch, "ave-job.exe");
    state.verifyBootstrap.mockImplementationOnce(bootstrap.resolveMxcHolderBootstrap);
    await expect(spawnMxcConfinedChild(spec())).rejects.toBeInstanceOf(MxcImagePathUnverifiedError);
    expect(state.verifyBootstrap).toHaveBeenCalledOnce();
    expect(state.lease).not.toHaveBeenCalled();
    expect(state.spawn).not.toHaveBeenCalled();
  } finally {
    state.bootstrapReadPath = undefined;
    configureHostResources(previous ?? { resourcePath: join(process.cwd(), "resources"), isPackaged: false });
  }
});
vi.mock("../mxc-extension-process.js", () => ({
  spawnMxcExtensionProcess: (...args: unknown[]) => state.spawn(...args),
  assertMxcExtensionSupervisorArtifacts: () => {},
  assertMxcExtensionSupervisorPreflight: (...args: unknown[]) => state.resolveSupervisor(...args),
}));
vi.mock("../../main/windows-job-launcher.js", () => ({ resolveWindowsJobLauncher: () => process.execPath }));
vi.mock("../windows-extension-job.js", async original => ({
  ...await original<typeof import("../windows-extension-job.js")>(),
  startWindowsExtensionJob: (...args: unknown[]) => state.startHostJob(...args),
}));
vi.mock("../extension-start-consent.js", async original => {
  const actual = await original<typeof import("../extension-start-consent.js")>();
  return {
    ...actual,
    authorizeTrustedWindowsStart: async (input: Parameters<typeof actual.authorizeTrustedWindowsStart>[0]) =>
      state.useRealConsent ? actual.authorizeTrustedWindowsStart(input) : { isCurrent: () => true, spend: () => true, discard: () => {} },
  };
});
vi.mock("../windows-extension-trust.js", async original => ({
  ...await original<typeof import("../windows-extension-trust.js")>(),
  prepareWindowsExtensionTrustStorage: async () => {},
}));
vi.mock("../admitted-obligation.js", async (original) => ({
  ...await original<typeof import("../admitted-obligation.js")>(),
  windowsObligationsApply: () => process.platform === "win32",
}));
vi.mock("../shell-working-directory-identity.js", async (original) => {
  const actual = await original<typeof import("../shell-working-directory-identity.js")>();
  return { ...actual, pinShellWorkingDirectory: vi.fn(async () => ({ isHeld: () => true, release: async () => {} })) };
});
vi.mock("../../main/managed-child-processes.js", async original => ({
  ...await original<typeof import("../../main/managed-child-processes.js")>(),
  assertManagedChildProcessAdmissionOpen: state.assertManagedAdmissionOpen,
  forceKillManagedChildProcesses: vi.fn(() => 0),
}));
vi.mock("../mxc-holder-lifetime.js", async original => {
  const actual = await original<typeof import("../mxc-holder-lifetime.js")>();
  return { ...actual, assertMxcHolderLifetimeAdmissionOpen: (scope?: string) => {
    state.assertHolderAdmissionOpen();
    actual.assertMxcHolderLifetimeAdmissionOpen(scope);
  } };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  // Synthetic Windows paths: canonical spelling is the lexical one, and the executable's file identity is a fixture stamp.
  const canonical = (path: string): string => {
    if (state.nativeRoot !== undefined && path.startsWith(state.nativeRoot)) return actual.realpathSync.native(path);
    const key = path.toLowerCase();
    if ([...state.missing].some((missing) => key === missing.toLowerCase() || key.startsWith(`${missing.toLowerCase()}\\`))) {
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    }
    for (const [link, target] of state.junctions) {
      if (key === link.toLowerCase() || key.startsWith(`${link.toLowerCase()}\\`)) return target + path.slice(link.length);
    }
    return path;
  };
  const realpathSync = Object.assign(canonical, { native: canonical });
  const lstatSync = (path: string, options?: { throwIfNoEntry?: boolean }) => {
    if (state.nativeRoot !== undefined && path.startsWith(state.nativeRoot)) return actual.lstatSync(path, options);
    if (options?.throwIfNoEntry === false && path === PREFLIGHT_PROTECTED_NAME && state.missing.has(path)) return undefined;
    canonical(path);
    const directory = !path.endsWith(".exe") && path !== "D:\\work\\entry.js";
    if (!directory) state.onExecutableStat?.();
    return { isDirectory: () => directory, isFile: () => !directory, isSymbolicLink: () => false,
      size: 8n, mtimeNs: state.executableMtime, birthtimeNs: 1n };
  };
  return {
    ...actual, existsSync: () => true, realpathSync, lstatSync,
    statSync: (path: string, options: Parameters<typeof actual.statSync>[1]) => {
      if (path === "C:\\runtime\\node.exe") return lstatSync(path);
      if (typeof path === "string" && path.startsWith(FIXTURE_RESOURCES)) {
        return { isFile: () => path.endsWith(".js") && !state.supervisorArtifactMissing, isDirectory: () => !path.endsWith(".js") };
      }
      if (path === win32.join(SYNTHETIC_MXC_STAGING_PARENT, "supervisor-state") && state.supervisorStateObstructed) {
        return { isFile: () => true, isDirectory: () => false };
      }
      return actual.statSync(path, options);
    },
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => args[0] === "C:\\runtime\\runtime.exe" || args[0] === "C:\\runtime\\node.exe"
      || args[0] === "D:\\work\\entry.js" || args[0] === state.bootstrapReadPath ? Buffer.from("fixture executable") : actual.readFileSync(...args),
  };
});

vi.mock("../../shared/windows-path-facts.js", async original => {
  const actual = await original<typeof import("../../shared/windows-path-facts.js")>();
  const facts = (path: string): ReturnType<typeof actual.pinWindowsPaths>[number] => {
    const exists = ![...state.missing].some(parent => path.toLowerCase() === parent.toLowerCase()
      || path.toLowerCase().startsWith(`${parent.toLowerCase()}\\`));
    const volume = exists ? "0x0000000000000007" : null;
    const fileIndex = exists ? `0x${createHash("md5").update(path.toLowerCase()).update(state.replacedPaths.has(path) ? "replaced" : "").digest("hex")}` : null;
    const directory = exists && !path.endsWith(".exe") && path !== "D:\\work\\entry.js";
    return {
      exists, canonical: exists ? path : null, directory, attributes: directory ? 16 : 0,
      volumeSerial: volume, volumeSerialNumber: volume, fileId: fileIndex, fileIndex,
      changeTime: exists ? `0x${state.executableStamp.toString(16).padStart(16, "0")}` : null,
      fileSystemName: null, reparseTag: 0, reparseTarget: null, ancestors: [],
    };
  };
  const pinWindowsPaths: typeof actual.pinWindowsPaths = paths => paths.map(path => {
    if (state.nativeRoot !== undefined && path.startsWith(state.nativeRoot)) {
      const [observed] = actual.pinWindowsPaths([path]);
      if (observed === undefined) throw new Error("Fixture path was not observed");
      return observed;
    }
    const ancestors = [];
    for (let parent = win32.dirname(path); parent !== path; parent = win32.dirname(parent)) {
      ancestors.unshift(facts(parent));
      if (parent === win32.dirname(parent)) break;
    }
    return { ...facts(path), ancestors };
  });
  const readWindowsDacls = () => [{ exists: true, currentUserSid: "S-1-5-21-1000", elevated: false }];
  return { ...actual, pinWindowsPaths, readWindowsDacls, readWindowsBootDacls: async () => readWindowsDacls() };
});

vi.mock("../windows-launch-account.js", () => ({
  readWindowsLaunchAccount: () => ({ currentUserSid: "S-1-5-21-1000", elevated: false }),
}));

import { liveMxcHolderWritableRoots, spawnConfinedChild, spawnMxcConfinedChild, type MxcConfinedChildSpawn, type MxcConfinedChildSpec } from "../confined-child.js";
import { __resetWindowsSandboxSubstrateForTest, getExtensionBackendPlan, setWindowsSandboxSubstrate } from "../sandbox-capability.js";
import { MxcRuntimeRootError } from "../mxc-runtime-floor.js";
import { mxcShellCapability, windowsSubstrateFor, type WindowsSandboxPlanInputs } from "../../boot/steps/windows-sandbox-plan.js";
import * as quarantine from "../sandbox-quarantine.js";
import { deferred } from "../../__tests__/support/deferred.js";
import * as watchedRows from "../windows-watched-rows.js";
import { hasWatchedWork, sweepWatchedRows, WatchedQuarantineError, watchedProtectedRows } from "../windows-watched-rows.js";

function spec(): MxcConfinedChildSpec {
  return { label: "worker:sample", command: "C:\\runtime\\runtime.exe", args: ["D:\\work\\entry.js"],
    cwd: "D:\\work", home: "D:\\work\\home", temp: "D:\\work\\temp",
    allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite: ["D:\\work"],
    egressOwner: { kind: "worker", role: "worker", pluginId: "sample", instanceId: "main" },
    workerTransport: "stdio-control-v1", baseEnv: { SYSTEMROOT: "C:\\Windows", LOCALAPPDATA: "C:\\local" },
    filesystemOwnership: { readRoots: [], writeRoots: ["D:\\work"], hostStorageRoots: [] }, holder: Object.freeze({ incarnation: "main" }),
  };
}
// Contract fields 1-5, as this start's ready frame reports them for the request it started.
const START: MxcExtensionStartEvidence = { installedPayloadVerified: true, baseContainerReady: true, exactRequestAccepted: true,
  uiEnabledRuntimeStarted: true, ancestorQueriesSupported: true };
const started = (request: unknown, evidence: MxcExtensionStartEvidence = START) =>
  ({ requestDigest: mxcRequestDigest(request as Parameters<typeof mxcRequestDigest>[0]), evidence });
/** A native start whose ready frame carried `startEvidence` (or nothing). */
function startWith(startEvidence: (request: unknown) => unknown) {
  const dispose = vi.fn().mockResolvedValue(undefined);
  state.spawn.mockImplementationOnce(async (request, options) => {
    const child = { id: 46, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      completion: new Promise(() => {}), startEvidence: startEvidence(request), dispose };
    options.onOwned(child);
    options.beforeSpawn();
    return child;
  });
  return dispose;
}

// A descendant laid out as a sibling of its parent's writable root, as rows 3-5 must do.
function siblingChild(parent: MxcConfinedChildSpawn, root = "D:\\child"): MxcConfinedChildSpec {
  return { ...spec(), parent, cwd: root, home: `${root}\\home`, temp: `${root}\\temp`, allowWrite: [root],
    filesystemOwnership: { readRoots: [], writeRoots: [root], hostStorageRoots: [] }, holder: Object.freeze({ incarnation: root }) };
}
function admitWrites(...allowWrite: string[]): void {
  state.admit.mockReturnValueOnce({ model: mxcPolicyModel({ allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite,
    denyRead: [], denyWrite: [], protectedFloor: [] }), assertStillValid: state.validate });
}
const ORIGINAL_PLATFORM = process.platform;

it.runIf(ORIGINAL_PLATFORM === "win32").each(["leaf", "parent"] as const)(
  "refuses a cwd replacement during holder footprint admission (%s)",
  async (replacement) => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const { tmpdir } = await import("node:os");
    const root = fs.realpathSync.native(fs.mkdtempSync(win32.join(tmpdir(), "mxc-holder-cwd-")));
    state.nativeRoot = root;
    const parent = win32.join(root, "parent");
    const cwd = win32.join(parent, "cwd");
    fs.mkdirSync(cwd, { recursive: true });
    const input = spec();
    const allowRead = [...(input.allowRead ?? []), root];
    state.admit.mockImplementationOnce(() => {
      if (replacement === "leaf") {
        fs.renameSync(cwd, win32.join(parent, "original"));
        fs.mkdirSync(cwd);
      } else {
        fs.renameSync(parent, win32.join(root, "original"));
        const target = win32.join(root, "replacement");
        fs.mkdirSync(win32.join(target, "cwd"), { recursive: true });
        fs.symlinkSync(target, parent, "junction");
      }
      return { model: mxcPolicyModel({ allowRead, allowWrite: input.allowWrite ?? [],
        denyRead: [], denyWrite: [], protectedFloor: [] }), assertStillValid: state.validate };
    });
    try {
      await expect(spawnMxcConfinedChild({
        ...input, cwd, allowRead,
        filesystemOwnership: { ...input.filesystemOwnership, readRoots: [root] },
      })).rejects.toThrow(/working directory/u);
      expect(state.spawn).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

beforeEach(() => {
  setProcessPlatform("win32");
  vi.clearAllMocks();
  state.realPlan = false;
  state.executableStamp = 1n;
  state.onExecutableStat = undefined;
  state.executableMtime = 1n;
  state.junctions.clear();
  state.replacedPaths.clear();
  state.nativeRoot = undefined;
  state.missing.clear();
  state.supervisorStateObstructed = false;
  state.supervisorArtifactMissing = false;
  state.useRealConsent = false;
  state.plan = planWindowsExtensionHolder({ requested: true, mxc: { state: "available" } });
  state.close.mockResolvedValue(undefined);
  state.lease.mockResolvedValue({ url: "http://127.0.0.1:43210", port: 43210, close: state.close });
  // An early native refusal can bypass the mocked boundary. Discard any queued behavior before the next case.
  state.validate.mockReset();
  state.admit.mockReset().mockReturnValue({ model: mxcPolicyModel({ allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite: ["D:\\work"],
    denyRead: [], denyWrite: [], protectedFloor: [] }), assertStillValid: state.validate });
  state.spawn.mockReset().mockImplementation(async (_request, options) => {
    const child = { id: 42, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      completion: new Promise(() => {}), startEvidence: started(_request), dispose: vi.fn().mockResolvedValue(undefined) };
    options.onOwned(child);
    options.beforeSpawn();
    return child;
  });
});
afterEach(async () => {
  // Release every holder a test left owned so its writable roots do not constrain the next test.
  await drainMxcHolderLifetimes();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  __resetWindowsSandboxSubstrateForTest();
  setProcessPlatform(ORIGINAL_PLATFORM);
});

describe("native confined holder admission", () => {
  it("rechecks the original cwd spelling after filesystem validation before supervisor startup", async () => {
    const cwd = "D:\\work\\project";
    state.spawn.mockImplementationOnce(async (_request, options) => {
      state.validate.mockImplementationOnce(() => { state.junctions.set(cwd, "D:\\work\\other"); });
      options.beforeSupervisor();
      throw new Error("Supervisor preparation accepted the redirected working directory");
    });
    await expect(spawnMxcConfinedChild({ ...spec(), cwd })).rejects.toMatchObject({
      name: "MxcProcessContractError", message: "Container working directory admission changed or could not be held",
    });
    expect(state.spawn).toHaveBeenCalledOnce();
  });

  it("reports a revoked directory read grant before a malformed supervisor path pin reply", async () => {
    const facts = await import("../../shared/windows-path-facts.js");
    const refusal = new PluginDirectoryReadGrantError("plugin-read-root-changed");
    const assertDirectoryReadAuthorityCurrent = vi.fn();
    state.spawn.mockImplementationOnce(async (_request, options) => {
      assertDirectoryReadAuthorityCurrent.mockImplementationOnce(() => { throw refusal; });
      const pin = vi.spyOn(facts, "pinWindowsPaths").mockImplementation(() => { throw new Error("Invalid Windows path pin"); });
      try {
        options.beforeSupervisor();
      } finally { pin.mockRestore(); }
    });
    await expect(spawnMxcConfinedChild({ ...spec(), assertDirectoryReadAuthorityCurrent })).rejects.toBe(refusal);
  });

  it("refuses a final write grant redirected above a deny between supervisor preparation and creation", async () => {
    const input = spec();
    const grant = "D:\\writable";
    const allowWrite = [input.cwd, grant];
    const allowRead = [...(input.allowRead ?? []), "D:\\read"];
    const denied = "D:\\read\\nested\\private";
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
      allowRead, allowWrite, denyRead: [denied], denyWrite: [], protectedFloor: [],
    }), assertStillValid: state.validate });
    const nativeCreate = vi.fn();
    state.spawn.mockImplementationOnce(async (request, options) => {
      options.beforeSupervisor();
      await Promise.resolve();
      expect(request.filesystem.readwritePaths.at(-1)).toBe(grant);
      state.junctions.set(grant, "D:\\read");
      options.beforeSpawn();
      nativeCreate();
    });
    const start = spawnMxcConfinedChild({ ...input, allowRead, allowWrite,
      filesystemOwnership: { ...input.filesystemOwnership, writeRoots: allowWrite } });
    await expect(start).rejects.toMatchObject({ code: "writable-deny-ancestor", denied, grant });
    expect(nativeCreate).not.toHaveBeenCalled();
  });

  it("passes the measured inner image identity and grants only the helper leaf", async () => {
    const input = spec();
    const holder = await spawnMxcConfinedChild(input);
    try {
      if (input.allowRead === undefined) throw new Error("Expected fixture read grants");
      expect(state.admit.mock.calls[0]?.[0].allowRead).toEqual([...input.allowRead, BOOTSTRAP]);
      const request = state.spawn.mock.calls[0]?.[0];
      expect(parseMxcHolderCommand(request.command)?.imageIdentity).toBe(mxcFixtureImageIdentity(input.command));
      const helperDirectory = win32.dirname(BOOTSTRAP);
      expect(request.filesystem.readonlyPaths.filter((path: string) => path.startsWith(helperDirectory))).toEqual([BOOTSTRAP]);
      expect(request.containment.config.filesystem.enumeratePaths).toEqual([]);
    } finally { await holder.release(); }
  });

  it.runIf(ORIGINAL_PLATFORM === "win32").each((["mcp", "hook"] as const).flatMap(caller => [
    { caller, mode: "attended", policy: {} },
    { caller, mode: "headless", policy: { headless: true } },
    { caller, mode: "remote", policy: { remoteControllerAuthority: { kind: "tailnet-controller" as const, actorId: "tailnet:fixture" as const } } },
    { caller, mode: "automation", policy: { unattendedStage: true as const } },
    { caller, mode: "invalid argv", policy: {} },
  ]))("orders external-image preflight for $caller ($mode)", async ({ caller, mode, policy }) => {
    const input = spec();
    const image = "C:\\runtime\\node.exe";
    const command = "node.exe";
    const argv = mode === "invalid argv" ? [...input.args, "line\nbreak"] : [...input.args];
    const { getConfiguredHostResources } = await import("../../main/host-resources.js");
    const previous = getConfiguredHostResources();
    configureHostResources({ resourcePath: FIXTURE_RESOURCES, isPackaged: true });
    const owner = { surfaceId: "desk", generation: 1 };
    const secretValues = new Map<string, string>();
    configureWindowsExtensionDesktop({
      secrets: async () => ({ read: key => secretValues.get(key) ?? null, write: async (key, value) => { secretValues.set(key, value); } }),
      surface: () => owner,
    });
    state.useRealConsent = true;
    state.startHostJob.mockClear();
    state.spawn.mockRejectedValueOnce(new MxcImagePathUnverifiedError());
    const ask = vi.fn<ExtensionStartAsker["ask"]>(async rows => new Map(rows.map(row => [row.key, "trust-definition"])));
    setExtensionStartAsker({ ask, notify: () => {} });
    state.spawnBundledHolder.mockImplementation((holder: Parameters<typeof spawnMxcBundledHolder>[0]) =>
      spawnMxcConfinedChild({
        ...input, command: resolveHostProgram(holder.command, holder.baseEnv), args: holder.args, egressOwner: holder.egressOwner,
        allowExternalImageLimitation: holder.allowExternalImageLimitation && holder.command === command,
      }));
    vi.stubEnv("Path", "C:\\runtime");
    vi.stubEnv("PATH", "C:\\runtime");
    try {
      const result = await runWithWindowsExtensionDesktopOwner("fixture", undefined, () =>
        turnExtensionPolicyContext.run({ allowExternalHooks: true, ...policy }, async () => {
          if (caller === "mcp") {
            const id = `external-image-${mode}`;
            const governance = governanceWithPolicy(buildPolicy([stdioApproval(id, command)]));
            const client = new McpClient({ id, transport: "stdio", command, args: argv, cwd: input.cwd },
              governance, new ToolRegistry(), unusedNetworkFetch);
            return client.connect().catch((error: Error) => error.message);
          }
          const result = await runOneHookScript({
            id: `external-image-${mode}`, hookType: "pre", hookPath: image, source: "config",
            command: [command, ...argv], configDir: process.cwd(),
            pluginOwner: { pluginId: "sample", pluginVersion: "1.0.0", activationId: "a", generationId: "gen", localId: "pre", fingerprint: "fixture" },
            isPluginActivationCurrent: () => true,
            confinement: { kind: "bundled", pluginId: "sample", dataDir: input.cwd, generationRoot: input.cwd },
          }, {
            hookType: "pre", toolName: "fixture", source: "builtin", category: "read", input: {},
            sessionId: "fixture", trustOrigin: "user-keyboard",
          }, { cwd: input.cwd });
          expect(result.decision).toBe("deny");
          return result.reason;
        }));
      if (mode === "attended") {
        expect(ask, result ?? "Unexpected successful start").toHaveBeenCalledOnce();
        expect(ask.mock.calls[0]?.[0][0]?.trustedWindows).toMatchObject({ command: image, reason: "image-path-unverified" });
        expect(state.lease).not.toHaveBeenCalled();
      } else {
        expect(ask).not.toHaveBeenCalled();
        expect(result).toContain(mode === "invalid argv" ? "forbidden control character" : new MxcImagePathUnverifiedError().message);
      }
      expect(state.startHostJob).not.toHaveBeenCalled();
    } finally {
      state.spawnBundledHolder.mockReset();
      setExtensionStartAsker(undefined);
      vi.unstubAllEnvs();
      configureHostResources(previous ?? { resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    }
  });

  it("uses the owner-approved bootstrap route for a local MCP image outside the protected installation", async () => {
    const input = spec();
    const holder = await spawnMxcConfinedChild({ ...input, ownerApprovedMcp: true,
      egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined } });
    try {
      const request = state.spawn.mock.calls[0]?.[0];
      expect(parseMxcHolderCommand(request.command)).toMatchObject({
        ownerApprovedMcp: true, imageIdentity: mxcFixtureImageIdentity(input.command),
      });
    } finally { await holder.release(); }
  });

  it.each(["hook", "mcp-server"] as const)("contains a PATH program for a %s by its image identity, with its configuration files denied", async role => {
    configureHostResources({ resourcePath: FIXTURE_RESOURCES, isPackaged: true });
    const input = { ...spec(), command: "C:\\runtime\\node.exe", workerTransport: undefined,
      allowProtectedNameLimitation: true, allowExternalImageLimitation: true,
      egressOwner: { kind: "worker" as const, role, pluginId: "sample" } };
    const pathRuntime = { image: input.command, denyRead: ["C:\\runtime\\.npmrc"] };
    const start = state.spawn.getMockImplementation();
    state.spawn.mockImplementationOnce(async (request, options) => {
      expect(options.pathRuntimeImage).toBe(input.command);
      expect(parseMxcHolderCommand(request.command)?.imageIdentity).toBe(mxcFixtureImageIdentity(input.command));
      options.onLifecycle({ type: "creating", imageChain: [{ path: BOOTSTRAP, identity: mxcFixtureImageIdentity(BOOTSTRAP) }] });
      return start?.(request, options);
    });
    const holder = await spawnMxcConfinedChild({ ...input, pathRuntime });
    expect(state.admit.mock.calls.at(-1)?.[0]).toMatchObject({ denyRead: pathRuntime.denyRead });
    await holder.release();
  });

  it.runIf(ORIGINAL_PLATFORM === "win32").each([
    ["a desktop session", {}],
    ["a scheduled session", { headless: true, unattendedStage: true as const }],
    ["a remote-controlled session", { remoteControllerAuthority: { kind: "tailnet-controller" as const, actorId: "tailnet:fixture" as const } }],
  ] as const)("refuses a failed contained start in %s without a question or a host start", async (_case, policy) => {
    const { getConfiguredHostResources } = await import("../../main/host-resources.js");
    const previous = getConfiguredHostResources();
    configureHostResources({ resourcePath: FIXTURE_RESOURCES, isPackaged: true });
    configureWindowsExtensionDesktop({ secrets: async () => ({ read: () => null, write: async () => {} }), surface: () => ({ surfaceId: "desk", generation: 1 }) });
    state.useRealConsent = true;
    state.startHostJob.mockClear();
    const ask = vi.fn<ExtensionStartAsker["ask"]>(async rows => new Map(rows.map(row => [row.key, "trust-definition"])));
    setExtensionStartAsker({ ask, notify: () => {} });
    const image = "C:\\runtime\\node.exe";
    state.spawn.mockRejectedValueOnce(new MxcImagePathUnverifiedError());
    state.spawnBundledHolder.mockImplementation((holder: Parameters<typeof spawnMxcBundledHolder>[0]) =>
      spawnMxcConfinedChild({ ...spec(), command: image, args: holder.args, workerTransport: undefined, egressOwner: holder.egressOwner,
        pathRuntime: { image, denyRead: [] } }));
    vi.stubEnv("PATH", "C:\\runtime");
    try {
      const result = await runWithWindowsExtensionDesktopOwner("fixture", undefined, () =>
        turnExtensionPolicyContext.run({ allowExternalHooks: true, ...policy }, () => runOneHookScript({
          id: "path-runtime", hookType: "pre", hookPath: image, source: "config", command: ["node", "hook.js"], configDir: process.cwd(),
          pluginOwner: { pluginId: "sample", pluginVersion: "1.0.0", activationId: "a", generationId: "gen", localId: "pre", fingerprint: "fixture" },
          isPluginActivationCurrent: () => true,
          confinement: { kind: "bundled", pluginId: "sample", dataDir: "D:\\work", generationRoot: "D:\\work" },
        }, { hookType: "pre", toolName: "fixture", source: "builtin", category: "read", input: {}, sessionId: "fixture", trustOrigin: "user-keyboard" },
        { cwd: "D:\\work" })));
      expect(result).toMatchObject({ decision: "deny", reason: expect.stringContaining(new MxcImagePathUnverifiedError().message) });
      expect(state.spawn).toHaveBeenCalledOnce();
      expect(ask).not.toHaveBeenCalled();
      expect(state.startHostJob).not.toHaveBeenCalled();
    } finally {
      state.spawnBundledHolder.mockReset();
      setExtensionStartAsker(undefined);
      vi.unstubAllEnvs();
      configureHostResources(previous ?? { resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    }
  });

  it.each<[string, Partial<MxcConfinedChildSpec>]>([
    ["another image", { command: "C:\\runtime\\other.exe" }],
    ["a plugin worker", { egressOwner: { kind: "worker", role: "worker", pluginId: "sample", instanceId: "main" } }],
    ["a server approved to run its own program", { ownerApprovedMcp: true }],
  ])("refuses a PATH program record for %s before any start", async (_case, change) => {
    await expect(spawnMxcConfinedChild({ ...spec(), command: "C:\\runtime\\node.exe", workerTransport: undefined,
      egressOwner: { kind: "worker", role: "mcp-server", pluginId: "sample" },
      pathRuntime: { image: "C:\\runtime\\node.exe", denyRead: [] }, ...change })).rejects.toBeInstanceOf(MxcImagePathUnverifiedError);
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it.each(["desktop", "headless", "line break"] as const)("orders the system node.exe image refusal for %s", async mode => {
    const { getConfiguredHostResources } = await import("../../main/host-resources.js");
    const resources = getConfiguredHostResources();
    configureHostResources({ resourcePath: FIXTURE_RESOURCES, isPackaged: true });
    const command = "C:\\Program Files\\nodejs\\node.exe";
    const allowRead = [win32.dirname(command), "C:\\Windows"];
    state.admit.mockReturnValue({ model: mxcPolicyModel({
      allowRead, allowWrite: ["D:\\work"], denyRead: [], denyWrite: [], protectedFloor: [],
    }), assertStillValid: state.validate });
    const { MxcImagePathUnverifiedError } = await import("../mxc-extension-errors.js");
    state.spawn.mockImplementationOnce(async () => { throw new MxcImagePathUnverifiedError(); });
    const launch = {
      ...spec(), command, allowRead, args: mode === "line break" ? ["bad\nargument"] : [],
      allowExternalImageLimitation: mode !== "headless",
    };
    try {
      const refusal = await spawnMxcConfinedChild(launch).catch((error: unknown) => error);
      if (mode === "desktop") {
        expect(refusal).toMatchObject({ name: "MxcExternalImageLimitationError", code: "image-path-unverified", image: command });
        expect(state.lease).not.toHaveBeenCalled();
      } else if (mode === "line break") {
        expect(refusal).toMatchObject({ message: "Container arguments contain a forbidden control character" });
        expect(state.lease).not.toHaveBeenCalled();
      } else {
        expect(refusal).toMatchObject({ name: "MxcImagePathUnverifiedError", code: "image-path-unverified" });
      }
    } finally {
      configureHostResources(resources ?? { resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    }
  });

  it.each([
    ["an ancestor is inside the grant", "D:\\work\\nested\\private", undefined],
    ["case and trailing separators differ", "d:\\WORK\\Nested\\Private\\", undefined],
    ["the deny uses a short name", "D:\\WORK~1\\nested\\private", "D:\\WORK~1"],
    ["the deny mixes separators", "D:/work\\nested/private", undefined],
    ["the deny uses an extended local path", "\\\\?\\D:\\work\\nested\\private", undefined],
  ] as const)("refuses an existing deny beneath an in-grant directory when %s", async (_case, deny, alias) => {
    if (alias !== undefined) state.junctions.set(alias, "D:\\work");
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
      allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite: ["D:\\work"],
      denyRead: [deny], denyWrite: [], protectedFloor: [],
    }), assertStillValid: state.validate });
    await expect(spawnMxcConfinedChild(spec())).rejects.toMatchObject({
      name: "MxcWritableDenyAncestorError", code: "writable-deny-ancestor",
    });
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it.each([
    ["the grant root is the parent", "D:\\work\\private", undefined],
    ["case and trailing separators differ", "d:\\WORK\\Private\\", undefined],
    ["the deny uses a short name", "D:\\WORK~1\\private", "D:\\WORK~1"],
    ["the deny mixes separators", "D:/work\\private", undefined],
    ["the deny uses an extended local path", "\\\\?\\D:\\work\\private", undefined],
  ] as const)("keeps an existing direct child denied when %s", async (_case, deny, alias) => {
    if (alias !== undefined) state.junctions.set(alias, "D:\\work");
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
      allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite: ["D:\\work"],
      denyRead: [deny], denyWrite: [], protectedFloor: [],
    }), assertStillValid: state.validate });
    const holder = await spawnMxcConfinedChild(spec());
    expect(state.spawn.mock.calls[0]?.[0].filesystem.deniedPaths).toEqual([expect.stringMatching(/^D:\\work\\private$/iu)]);
    await holder.release();
  });

  it.each([
    ["ordinary UNC", "\\\\server\\share\\private"],
    ["extended UNC", "\\\\?\\UNC\\server\\share\\private"],
  ])("refuses an inadmissible %s deny before native start", async (_case, deny) => {
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
      allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite: ["D:\\work"],
      denyRead: [deny], denyWrite: [], protectedFloor: [],
    }), assertStillValid: state.validate });
    await expect(spawnMxcConfinedChild(spec())).rejects.toThrow(/share/i);
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it.each([
    ["the paths are equal", "D:\\work\\private"],
    ["the write grant is below the deny", "D:\\work\\private\\nested"],
  ])("emits the deny and removes the covered write when %s", async (_case, coveredWrite) => {
    const deny = "D:\\work\\private", keptWrite = "D:\\work\\output";
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
      allowRead: ["C:\\runtime", "C:\\Windows", "D:\\work"], allowWrite: [coveredWrite, keptWrite],
      denyRead: [], userDenyRead: [deny], denyWrite: [], protectedFloor: [],
    }), assertStillValid: state.validate });
    const holder = await spawnMxcConfinedChild({ ...spec(), home: `${keptWrite}\\home`, temp: `${keptWrite}\\temp` });
    const filesystem = state.spawn.mock.calls[0]?.[0].filesystem;
    expect(filesystem.readwritePaths).toEqual([keptWrite]);
    expect(filesystem.readonlyPaths).not.toContain(coveredWrite);
    expect(filesystem.deniedPaths).toEqual([deny]);
    await holder.release();
  });

  it("refuses when a disjoint denied path resolves beneath a write grant after ranking", async () => {
    const deny = "D:\\read\\private";
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
      allowRead: ["C:\\runtime", "C:\\Windows", "D:\\read"], allowWrite: ["D:\\work"],
      denyRead: [deny], denyWrite: [], protectedFloor: [],
    }), assertStillValid: state.validate });
    state.lease.mockImplementationOnce(async () => {
      state.junctions.set(deny, "D:\\work\\nested\\private");
      return { url: "http://127.0.0.1:43210", close: state.close };
    });
    await expect(spawnMxcConfinedChild(spec())).rejects.toMatchObject({
      code: "writable-deny-ancestor", denied: deny, grant: "D:\\work",
    });
    expect(state.lease).toHaveBeenCalledOnce();
    expect(state.spawn).not.toHaveBeenCalled();
    expect(state.close).toHaveBeenCalledOnce();
  });

  it("names the denied path and its covering write grant in the refusal", async () => {
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
      allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite: ["D:\\work"],
      denyRead: ["D:\\work\\nested\\private"], denyWrite: [], protectedFloor: [],
    }), assertStillValid: state.validate });
    const refusal = await spawnMxcConfinedChild(spec()).then(() => undefined, (error: unknown) => error as Error);
    expect(refusal).toMatchObject({ code: "writable-deny-ancestor", denied: "D:\\work\\nested\\private", grant: "D:\\work" });
    expect(refusal?.message).toContain("D:\\work\\nested\\private");
    expect(refusal?.message.endsWith("(writable-deny-ancestor)")).toBe(true);
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("starts with a vacant protected name directly under a write root still denied", async () => {
    const deny = "D:\\work\\.agents";
    state.missing.add(deny);
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
      allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite: ["D:\\work"],
      denyRead: [], denyWrite: [deny], requiredWriteDenies: [deny], protectedFloor: [],
    }), assertStillValid: state.validate });
    const holder = await spawnMxcConfinedChild(spec());
    expect(state.spawn.mock.calls[0]?.[0].filesystem.deniedPaths).toContain(deny);
    await holder.release();
  });

  const protectedNamePreflightCases = [
    { row: "1", scenario: "configured loader environment", message: "holder-environment-refused" },
    { row: "3", scenario: "configured overlap with the protected deny", message: "writable-deny-ancestor" },
    { row: "3", scenario: "working directory missing", message: "Container working directory admission changed or could not be held" },
    { row: "4", scenario: "invalid holder identity", message: "Extension holder incarnation is invalid or already admitted" },
    { row: "5", scenario: "cancelled caller", message: "Fixture start cancelled" },
    { row: "5", scenario: "invalidated caller", message: "Fixture caller admission changed" },
    { row: "6", scenario: "line-break argument", message: "Container arguments contain a forbidden control character" },
    { row: "6", scenario: "duplicate holder environment", message: "Container holder environment contains duplicate keys" },
    { row: "7", scenario: "invalid request environment key", message: "Invalid extension container request" },
    { row: "8", scenario: "caller request mismatch", message: "Fixture request mismatch" },
    { row: "9", scenario: "missing supervisor", message: "Native extension supervisor is unavailable" },
    { row: "9", scenario: "unmeasurable release root", message: "ENOENT:" },
    { row: "9", scenario: "closed managed-process admission", message: "after shutdown started" },
    { row: "9", scenario: "closed holder-lifetime admission", message: "Container holder admission is closed: fixture shutdown" },
    { row: "9a", scenario: "obstructed supervisor state", message: "EEXIST: file already exists, mkdir" },
    { row: "10", scenario: "required process isolation", message: "writable-deny-ancestor" },
    { row: "G1", scenario: "oversized supervisor frame", message: "Supervisor frame exceeds limit" },
    { row: "G2", scenario: "invalid static payload", message: "Native payload hash mismatch" },
    { row: "G2", scenario: "invalid supervisor runtime inventory", message: "Native supervisor runtime inventory changed" },
  ] as const;

  it("generates the F table from the protected-name preflight cases", () => {
    const table = [
      "| F row | Fault paired with the protected-name conflict | Refusal message |",
      "| --- | --- | --- |",
      ...protectedNamePreflightCases.map(({ row, scenario, message }) => `| ${row} | ${scenario} | ${message} |`),
    ];
    const recorded = readFileSync(new URL("./__snapshots__/windows-protected-name-preflight.md", import.meta.url), "utf8");
    expect(recorded).toBe(`${table.join("\n")}\n`);
  });

  it.each([["hook", true], ["mcp-server", true], ["plugin-child", false]] as const)("admits a %s with its own package's read row open: %s", async (role, open) => {
    state.admit.mockImplementationOnce(() => { throw new Error("Stopped at admission"); });
    await expect(spawnMxcConfinedChild({ ...spec(), egressOwner: { kind: "worker", role, pluginId: "sample", instanceId: "pre" } }))
      .rejects.toThrow("Stopped at admission");
    expect(state.admit.mock.calls[0]?.[4]).toBe(open);
  });

  it.each(([
    { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "server" },
    { kind: "worker", role: "plugin-child", pluginId: "sample" },
    { kind: "worker", role: "hook", pluginId: "sample", instanceId: "pre" },
  ] as const).flatMap(egressOwner => protectedNamePreflightCases.map(row => ({ ...row, egressOwner }))))(
    "F $row refuses $scenario before protected-name classification ($egressOwner.role)",
    async ({ egressOwner, scenario, message }) => {
    const deny = PREFLIGHT_PROTECTED_NAME;
    state.missing.add(deny);
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
      allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite: ["D:\\work"],
      denyRead: [], denyWrite: [deny], requiredWriteDenies: [deny], protectedFloor: [],
    }), configuredWriteDenies: scenario === "configured overlap with the protected deny" ? [deny] : [], assertStillValid: state.validate });
    const { assertMxcExtensionSupervisorPreflight } = await vi.importActual<typeof import("../mxc-extension-process.js")>("../mxc-extension-process.js");
    const { getConfiguredHostResources } = await import("../../main/host-resources.js");
    const previous = getConfiguredHostResources();
    configureHostResources({ resourcePath: FIXTURE_RESOURCES, isPackaged: true });
    let releaseFixture: string | undefined;
    let releaseRoot: string | undefined;
    state.resolveSupervisor.mockImplementation((request, root, paths) => {
      assertMxcExtensionSupervisorPreflight(request, releaseRoot ?? root, paths, {
        verifyMxcSdk: () => {
          if (scenario === "invalid static payload") throw new MxcIntegrityError("Native payload hash mismatch");
          return { sdkRoot: "C:\\fixture-ave", nativeDirectories: [], addonPath: "C:\\fixture-ave\\addon.node" };
        },
        verifyMxcSupervisorRuntime: () => {
          if (scenario === "invalid supervisor runtime inventory") throw new MxcIntegrityError(message);
          return [];
        },
      });
    });
    state.supervisorArtifactMissing = scenario === "missing supervisor";
    state.supervisorStateObstructed = scenario === "obstructed supervisor state";
    if (scenario === "closed managed-process admission") {
      state.assertManagedAdmissionOpen.mockImplementationOnce(() => {}).mockImplementation(label => {
        throw new Error(`[managed-child] refusing to spawn '${label}' after shutdown started`);
      });
    }
    if (scenario === "closed holder-lifetime admission") {
      state.assertHolderAdmissionOpen.mockImplementation(() => { throw new Error(message); });
    }
    if (scenario === "required process isolation") vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "1");
    const launch = spec();
    if (scenario === "working directory missing") state.missing.add(launch.cwd);
    const component = egressOwner.role === "mcp-server" ? "mcp-stdio" : egressOwner.role === "hook" ? "plugin-hook" : "plugin-child";
    const surface = { surfaceId: "desk", generation: 1 };
    state.useRealConsent = true;
    configureWindowsExtensionDesktop({
      secrets: async () => ({ read: () => null, write: async () => {} }), surface: () => surface,
    });
    const ask = vi.fn<ExtensionStartAsker["ask"]>(async () => new Map());
    setExtensionStartAsker({ ask, notify: () => {} });
    const egressBefore = liveEgressInvocationCount();
    try {
      if (scenario === "unmeasurable release root") {
        releaseFixture = mkdtempSync(join(tmpdir(), "mxc-release-root-"));
        releaseRoot = join(releaseFixture, "release");
        // A dangling directory link has an lstat entry but no canonical path.
        symlinkSync(join(releaseFixture, "missing"), releaseRoot, ORIGINAL_PLATFORM === "win32" ? "junction" : "dir");
        state.nativeRoot = releaseFixture;
      }
      vi.stubEnv("SystemRoot", "C:\\Windows");
      const input = {
        ...launch, egressOwner,
        ...(scenario === "invalid holder identity" ? { holder: null as never } : {}),
        ...(scenario === "cancelled caller" ? { signal: AbortSignal.abort(new Error(message)) } : {}),
        ...(scenario === "invalidated caller" ? { assertStillValid: () => { throw new Error(message); } } : {}),
        ...(scenario === "line-break argument" ? { args: ["first\nsecond"] } : {}),
        ...(scenario === "duplicate holder environment" ? { holderEnv: { TEST: "1", test: "2" } } : {}),
        ...(scenario === "invalid request environment key" ? { holderEnv: { "TEST=INVALID": "1" } } : {}),
        ...(scenario === "oversized supervisor frame" ? { holderEnv: { TEST: "x".repeat(66_000) } } : {}),
        ...(scenario === "caller request mismatch" ? { assertRequest: () => { throw new Error(message); } } : {}),
      };
      let mxcRefusal: unknown;
      const atMxcBoundary = async (allowProtectedNameLimitation: boolean) => {
        if (scenario !== "configured loader environment") {
          return spawnMxcConfinedChild({ ...input, allowProtectedNameLimitation }).catch((error: unknown) => {
            mxcRefusal = error;
            throw error;
          });
        }
        const baseEnv = { ...input.baseEnv, NODE_OPTIONS: "--trace-warnings" };
        if (egressOwner.role === "plugin-child") {
          const { prepareMxcPluginChildLaunch } = await import("../../plugins/isolation/mxc-plugin-child-launch.js");
          return prepareMxcPluginChildLaunch({
            pluginId: egressOwner.pluginId, command: input.command, cwd: input.cwd, baseEnv,
            pluginDataDir: input.cwd, envelope: { read: [], write: [input.cwd] },
          });
        }
        const { spawnMxcBundledHolder } =
          await vi.importActual<typeof import("../../sandbox/wrap-bundled-command.js")>("../../sandbox/wrap-bundled-command.js");
        return spawnMxcBundledHolder({
          ...input, baseEnv, holderEnv: {}, egressOwner, allowRead: input.allowRead ?? [], allowWrite: input.allowWrite ?? [],
          ownedReadRoots: [], allowProtectedNameLimitation,
        });
      };
      const startFixture = async () => {
        if (ORIGINAL_PLATFORM === "win32" && (egressOwner.role === "mcp-server" || egressOwner.role === "hook")) {
          state.spawnBundledHolder.mockImplementation((holder: Parameters<typeof spawnMxcBundledHolder>[0]) =>
            atMxcBoundary(holder.allowProtectedNameLimitation === true));
          if (egressOwner.role === "mcp-server") {
            const id = `f-preflight-${scenario}`;
            const governance = governanceWithPolicy(buildPolicy([stdioApproval(id, input.command)]));
            const client = new McpClient({ id, transport: "stdio", command: input.command, cwd: input.cwd },
              governance, new ToolRegistry(), unusedNetworkFetch);
            try { return await client.connect(); }
            finally { await client.disconnect(); }
          }
          const root = mkdtempSync(join(tmpdir(), "ave-f-hook-"));
          try {
            const result = await runOneHookScript({
              id: "f-preflight-hook", hookType: "pre", command: [input.command], hookPath: input.command,
              configDir: root, source: "config",
              isPluginActivationCurrent: () => true,
              confinement: { kind: "bundled", pluginId: "sample", generationRoot: root, dataDir: root },
            }, { hookType: "pre", toolName: "fs_write", source: "builtin", category: "write", input: {},
              sessionId: "fixture", trustOrigin: "user-keyboard" }, { cwd: root });
            expect(result.decision).toBe("deny");
            return { message: result.reason };
          } finally {
            await cleanupTmpDir(root);
          }
        }
        if (ORIGINAL_PLATFORM === "win32") {
          const root = mkdtempSync(win32.join(tmpdir(), "ave-f-child-"));
          const pluginId = "f-preflight-child";
          const manifest = { id: pluginId, name: pluginId, version: "1.0.0", entry: "plugin.mjs", description: "Preflight fixture",
            requires: { hostProtocol: "5" }, tools: [] };
          state.spawnPluginChild.mockImplementation((...args: Parameters<typeof spawnMxcPluginChild>) =>
            atMxcBoundary(args[3]?.allowProtectedNameLimitation === true));
          const factory = createOutOfProcessPluginFactory({
            manifest, launch: { kind: "entry", entryPath: win32.join(root, "plugin.mjs") },
            prepareMxcChild: async () => {
              if (scenario === "configured loader environment") await atMxcBoundary(false);
              return nativePluginLaunch();
            },
            registerSandboxEnvelope: () => ({ assertCurrent() {}, dispose() {}, quarantine() {}, terminating() {} }),
          });
          try {
            const instance = await factory({
              pluginId, pluginRoot: root, hostRoot: root, pluginDataDir: root, pluginSocketDir: win32.join(root, "sockets"),
              userHome: root, aveHome: root, config: {}, hostApi: createNoopHostApiForTests(pluginId, manifest, root),
            });
            await instance.stop?.();
            return instance;
          } finally {
            await cleanupTmpDir(root);
          }
        }
        const attempt = openWindowsExtensionAttempt(windowsExtensionKey(component, "fixture", `preflight-${scenario}`));
        try {
          return await startWindowsExtension({
            kind: component, componentId: "fixture", attempt, assertCurrent() {},
            ...(component === "plugin-hook" ? { hookInvocation: { sessionId: "fixture", environmentConfiguration: {} } } : {}),
          }, {
            mxcSelected: () => true,
            ordinary: async () => { throw new Error("Fixture routed away from MXC"); },
            managed: start => start({
              mxc: admission => atMxcBoundary(admission.allowProtectedNameLimitation === true),
              readDefinition: () => { throw new Error("Fixture reached trusted definition capture"); },
            }),
          });
        } finally {
          attempt.abandon();
        }
      };
      const failure = await runWithWindowsExtensionDesktopOwner("fixture", undefined, startFixture).catch((error: unknown) => error);
      expect(failure).not.toBeInstanceOf(MxcProtectedNameLimitationError);
      expect(failure).toMatchObject({ message: expect.stringContaining(message) });
      if (scenario === "unmeasurable release root") {
        expect(mxcRefusal).toMatchObject({ code: "ENOENT", syscall: "realpath", path: releaseRoot });
      }
      if (scenario === "obstructed supervisor state") {
        expect(mxcRefusal).toMatchObject({ constructor: Error, code: "EEXIST" });
        if (egressOwner.role !== "hook" || ORIGINAL_PLATFORM !== "win32") {
          expect(failure).toMatchObject({ constructor: Error, code: "EEXIST" });
        }
      }
      expect(liveEgressInvocationCount()).toBe(egressBefore);
      expect(state.lease).not.toHaveBeenCalled();
      expect(state.spawn).not.toHaveBeenCalled();
      expect(ask).not.toHaveBeenCalled();
      expect(state.startHostJob).not.toHaveBeenCalled();
      if (scenario === "configured loader environment") expect(state.admit).not.toHaveBeenCalled();
    } finally {
      state.spawnBundledHolder.mockReset();
      state.spawnPluginChild.mockReset();
      setExtensionStartAsker(undefined);
      state.resolveSupervisor.mockReset();
      state.assertManagedAdmissionOpen.mockReset();
      state.assertHolderAdmissionOpen.mockReset();
      vi.unstubAllEnvs();
      configureHostResources(previous ?? { resourcePath: join(process.cwd(), "resources"), isPackaged: false });
      if (releaseFixture !== undefined) await cleanupTmpDir(releaseFixture);
    }
  });

  it.each([true, false])("preflights supervisor availability (%s) for a protected-name conflict", async supervisorPresent => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    const deny = "D:\\work\\.ave\\commands";
    state.missing.add(deny);
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
      allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite: ["D:\\work"],
      denyRead: [], denyWrite: [deny], requiredWriteDenies: [deny], protectedFloor: [],
    }), assertStillValid: state.validate });
    if (!supervisorPresent) state.resolveSupervisor.mockImplementationOnce(() => {
      throw new MxcCapabilityUnavailableError("Native extension supervisor is unavailable");
    });
    const start = spawnMxcConfinedChild({
      ...spec(), allowProtectedNameLimitation: true, egressOwner: { kind: "worker", role: "plugin-child", pluginId: "sample" },
    });
    await expect(start).rejects.toMatchObject(supervisorPresent
      ? { code: "writable-deny-ancestor", denied: deny, grant: "D:\\work",
        scope: [{ denied: deny, grant: "D:\\work", kind: "required-protected-name", denyRows: [{ row: deny, source: "floor" }] }] }
      : { name: "MxcCapabilityUnavailableError", message: "Native extension supervisor is unavailable" });
    expect(state.resolveSupervisor.mock.lastCall?.[0]).toMatchObject({
      network: { runtimeConfig: { networkProxy: "http://127.0.0.1:65535" } },
    });
    expect(state.lease).not.toHaveBeenCalled();
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("reports the ordinary ranked deny-ancestor refusal when process isolation is required", async () => {
    const deny = "D:\\work\\.ave\\commands";
    state.missing.add(deny);
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
      allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite: ["D:\\work"],
      denyRead: [], denyWrite: [deny], requiredWriteDenies: [deny], protectedFloor: [],
    }), assertStillValid: state.validate });
    const previous = process.env.AVE_PLUGIN_WORKER_CONFINEMENT;
    process.env.AVE_PLUGIN_WORKER_CONFINEMENT = "1";
    try {
      const failure = await spawnMxcConfinedChild({
        ...spec(), allowProtectedNameLimitation: true,
        egressOwner: { kind: "worker", role: "plugin-child", pluginId: "sample" },
      }).catch((error: unknown) => error);
      expect(state.lease).not.toHaveBeenCalled();
      expect(state.spawn).not.toHaveBeenCalled();
      expect(failure).not.toBeInstanceOf(MxcProtectedNameLimitationError);
      expect(failure).toMatchObject(new MxcWritableDenyAncestorError(deny, "D:\\work"));
    } finally {
      if (previous === undefined) delete process.env.AVE_PLUGIN_WORKER_CONFINEMENT;
      else process.env.AVE_PLUGIN_WORKER_CONFINEMENT = previous;
    }
  });

  it.runIf(ORIGINAL_PLATFORM === "win32").each<{ kind: string; policy: TurnExtensionPolicy }>([
    { kind: "headless", policy: { allowExternalHooks: true, headless: true } },
    { kind: "remote", policy: { allowExternalHooks: true,
      remoteControllerAuthority: { kind: "tailnet-controller", actorId: "tailnet:fixture" } } },
  ])("keeps main's ranked MCP refusal for a $kind start with a missing supervisor", async ({ kind, policy }) => {
    const input = spec();
    const deny = win32.join(input.cwd, ".ave", "commands");
    state.missing.add(deny);
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
      allowRead: input.allowRead ?? [], allowWrite: [input.cwd], denyRead: [], denyWrite: [deny],
      requiredWriteDenies: [deny], protectedFloor: [],
    }), assertStillValid: state.validate });
    const { assertMxcExtensionSupervisorPreflight } = await vi.importActual<typeof import("../mxc-extension-process.js")>("../mxc-extension-process.js");
    const { getConfiguredHostResources } = await import("../../main/host-resources.js");
    const previousResources = getConfiguredHostResources();
    configureHostResources({ resourcePath: join(process.cwd(), "absent-supervisor-fixture"), isPackaged: true });
    state.resolveSupervisor.mockImplementationOnce(assertMxcExtensionSupervisorPreflight);
    state.spawnBundledHolder.mockImplementationOnce((holder: Parameters<typeof spawnMxcBundledHolder>[0]) =>
      spawnMxcConfinedChild({
        ...input, command: holder.command, args: holder.args, egressOwner: holder.egressOwner,
        allowProtectedNameLimitation: holder.allowProtectedNameLimitation,
      }));
    const surface = { surfaceId: "desk", generation: 1 };
    configureWindowsExtensionDesktop({
      secrets: async () => ({ read: () => null, write: async () => {} }), surface: () => surface,
    });
    const ask = vi.fn(async () => new Map<string, "no">());
    setExtensionStartAsker({ ask, notify: () => {} });
    const id = `ineligible-supervisor-${kind}`;
    const governance = governanceWithPolicy(buildPolicy([stdioApproval(id, input.command)]));
    const client = new McpClient({ id, transport: "stdio", command: input.command, cwd: input.cwd }, governance, new ToolRegistry(), unusedNetworkFetch);
    try {
      const connect = () => turnExtensionPolicyContext.run(policy, () => client.connect());
      const failure = await runWithWindowsExtensionDesktopOwner("local", undefined, connect).catch((error: unknown) => error);
      expect(failure).toMatchObject(new MxcWritableDenyAncestorError(deny, input.cwd));
      expect(state.resolveSupervisor).not.toHaveBeenCalled();
      expect(state.lease).not.toHaveBeenCalled();
      expect(state.spawn).not.toHaveBeenCalled();
      expect(ask).not.toHaveBeenCalled();
    } finally {
      configureHostResources(previousResources ?? { resourcePath: join(process.cwd(), "resources"), isPackaged: false });
      state.resolveSupervisor.mockReset();
      state.spawnBundledHolder.mockReset();
      setExtensionStartAsker(undefined);
    }
  });

  it("reports the ordinary ranked deny-ancestor refusal for a process-kind plugin child", async () => {
    const input = spec();
    const deny = win32.join(input.cwd, ".ave", "commands");
    const launch = nativePluginLaunch();
    const staging = win32.dirname(launch.home);
    const write = [input.cwd, staging];
    state.missing.add(deny);
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
      allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite: write,
      denyRead: [], denyWrite: [deny], requiredWriteDenies: [deny], protectedFloor: [],
    }), assertStillValid: state.validate });
    const start = spawnMxcPluginChild({
      ...launch, filesystemOwnership: { ...launch.filesystemOwnership, writeRoots: write },
    }, {
      pluginId: "sample", command: input.command, args: input.args, cwd: input.cwd, baseEnv: input.baseEnv,
      envelope: { read: [], write: [input.cwd] }, floorPierces: [], processEnv: {},
    });

    await expect(start).rejects.toMatchObject(new MxcWritableDenyAncestorError(deny, input.cwd));
    expect(state.lease).not.toHaveBeenCalled();
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it.runIf(ORIGINAL_PLATFORM === "win32").each(["hook", "entry child"] as const)(
    "keeps the ranked refusal for a headless %s with a missing supervisor",
    async caller => {
      const input = spec();
      const denied = win32.join(input.cwd, ".ave", "commands");
      const launch = nativePluginLaunch();
      const write = [input.cwd, win32.dirname(launch.home)];
      state.missing.add(denied);
      state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
        allowRead: input.allowRead ?? [], allowWrite: write, denyRead: [], denyWrite: [denied],
        requiredWriteDenies: [denied], protectedFloor: [],
      }), assertStillValid: state.validate });
      const { assertMxcExtensionSupervisorPreflight } = await vi.importActual<typeof import("../mxc-extension-process.js")>("../mxc-extension-process.js");
      const { getConfiguredHostResources } = await import("../../main/host-resources.js");
      const previousResources = getConfiguredHostResources();
      configureHostResources({ resourcePath: join(process.cwd(), "absent-supervisor-fixture"), isPackaged: true });
      state.resolveSupervisor.mockImplementationOnce(assertMxcExtensionSupervisorPreflight);
      state.spawnBundledHolder.mockImplementationOnce((holder: Parameters<typeof spawnMxcBundledHolder>[0]) =>
        spawnMxcConfinedChild({
          ...input, command: holder.command, args: holder.args, egressOwner: holder.egressOwner,
          filesystemOwnership: { ...input.filesystemOwnership, writeRoots: write },
          allowProtectedNameLimitation: holder.allowProtectedNameLimitation,
        }));
      configureWindowsExtensionDesktop({
        secrets: async () => ({ read: () => null, write: async () => {} }), surface: () => ({ surfaceId: "desk", generation: 1 }),
      });
      const ask = vi.fn(async () => new Map<string, "no">());
      setExtensionStartAsker({ ask, notify: () => {} });
      const run = async () => {
        const refusal = new MxcWritableDenyAncestorError(denied, input.cwd);
        if (caller === "entry child") {
          await expect(spawnMxcPluginChild({
            ...launch, filesystemOwnership: { ...launch.filesystemOwnership, writeRoots: write },
          }, {
            pluginId: "sample", command: input.command, args: input.args, cwd: input.cwd, baseEnv: input.baseEnv,
            envelope: { read: [], write: [input.cwd] }, floorPierces: [],
          })).rejects.toMatchObject(refusal);
        } else {
          const result = await runOneHookScript({
            id: "sample:pre", hookType: "pre", hookPath: input.command, source: "config",
            command: [input.command, ...input.args], configDir: process.cwd(),
            confinement: { kind: "bundled", pluginId: "sample", dataDir: input.cwd, generationRoot: input.cwd },
          }, {
            hookType: "pre", toolName: "fixture", source: "builtin", category: "read", input: {},
            sessionId: "fixture", trustOrigin: "user-keyboard",
          });
          expect(result).toMatchObject({ decision: "deny", reason: expect.stringContaining(refusal.message) });
        }
      };
      try {
        await runWithWindowsExtensionDesktopOwner("fixture", undefined, () =>
          turnExtensionPolicyContext.run({ allowExternalHooks: true, headless: true }, run));
        expect(state.resolveSupervisor).not.toHaveBeenCalled();
        expect(state.lease).not.toHaveBeenCalled();
        expect(state.spawn).not.toHaveBeenCalled();
        expect(ask).not.toHaveBeenCalled();
      } finally {
        configureHostResources(previousResources ?? { resourcePath: join(process.cwd(), "resources"), isPackaged: false });
        state.resolveSupervisor.mockReset();
        state.spawnBundledHolder.mockReset();
        setExtensionStartAsker(undefined);
      }
    },
  );

  it.each([false, true])("refuses a host limitation when a second write deny overlaps a required protected name (configured: %s)", async configured => {
    const work = "D:\\work";
    const deny = win32.join(work, ".ave", "commands");
    state.missing.add(deny);
    state.admit.mockReturnValueOnce({ configuredWriteDenies: configured ? [deny] : [], model: buildPolicyModel({
      floors: [policyFloorRow(deny, "ro", "protected-name", true), requiredWriteDenyRow(deny)],
      userGrants: [], launchGrants: [],
      extensionManifests: [policyGrantRow(work, "rw", "extension-manifest", true),
        policyGrantRow(BOOTSTRAP, "ro", "extension-manifest", true),
        policyGrantRow("C:\\runtime", "ro", "extension-manifest", true),
        policyGrantRow("C:\\Windows", "ro", "extension-manifest", true)],
    }), assertStillValid: state.validate });
    const start = spawnMxcConfinedChild({
      ...spec(), allowProtectedNameLimitation: true, egressOwner: { kind: "worker", role: "plugin-child", pluginId: "sample" },
    });
    await expect(start).rejects.toMatchObject({ name: "MxcWritableDenyAncestorError", denied: deny });
    expect(state.lease).not.toHaveBeenCalled();
    expect(state.spawn).not.toHaveBeenCalled();
  });

  // An attended start brings both admissions. A packaged build refused this pair of limitations before, so it offers no card.
  it.each([
    ["a packaged build", true, true, "MxcWritableDenyAncestorError"],
    ["a development build", false, true, "MxcProtectedNameLimitationError"],
    ["an unattended start", false, undefined, "MxcWritableDenyAncestorError"],
  ] as const)("keeps the earlier protected-name outcome of a PATH program for %s", async (_case, isPackaged, attended, name) => {
    configureHostResources({ resourcePath: FIXTURE_RESOURCES, isPackaged });
    const deny = "D:\\work\\.ave\\commands";
    const image = "C:\\runtime\\node.exe";
    state.missing.add(deny);
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
      allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite: ["D:\\work"],
      denyRead: [], denyWrite: [deny], requiredWriteDenies: [deny], protectedFloor: [],
    }), assertStillValid: state.validate });
    await expect(spawnMxcConfinedChild({ ...spec(), command: image, workerTransport: undefined,
      allowProtectedNameLimitation: attended, allowExternalImageLimitation: attended,
      egressOwner: { kind: "worker", role: "hook", pluginId: "sample" }, pathRuntime: { image, denyRead: [] } }))
      .rejects.toMatchObject({ name, denied: deny });
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("changes the limitation proof when a vacant protected name's anchor is replaced", async () => {
    const deny = "D:\\work\\.ave\\commands";
    state.missing.add(deny);
    const preflight = async () => {
      state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
        allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite: ["D:\\work"],
        denyRead: [], denyWrite: [deny], requiredWriteDenies: [deny], protectedFloor: [],
      }), assertStillValid: state.validate });
      return spawnMxcConfinedChild({
        ...spec(), allowProtectedNameLimitation: true, egressOwner: { kind: "worker", role: "plugin-child", pluginId: "sample" },
      }).catch(error => error);
    };
    const first = await preflight();
    expect(first).toMatchObject({ name: "MxcProtectedNameLimitationError" });
    state.replacedPaths.add("D:\\work\\.ave");
    const changed = await preflight();
    expect(changed).toMatchObject({ name: "MxcProtectedNameLimitationError" });
    expect(changed.scope).not.toEqual(first.scope);
    expect(state.lease).not.toHaveBeenCalled();
  });

  it("preserves a revoked directory read grant refusal when pin teardown also fails", async () => {
    const refusal = new PluginDirectoryReadGrantError("plugin-read-root-changed");
    const teardown = new Error("Windows path facts helper teardown could not be confirmed");
    const closePins = vi.spyOn(Object.getPrototypeOf(createWindowsPinScope()) as ReturnType<typeof createWindowsPinScope>, "close")
      .mockRejectedValueOnce(teardown);
    state.lease.mockImplementationOnce(async (_token: string, check: () => void) => {
      state.validate.mockImplementationOnce(() => { throw refusal; });
      check();
      throw new Error("Lease admission unexpectedly succeeded");
    });
    try {
      const rejected = spawnMxcConfinedChild(spec());
      await expect(rejected).rejects.toBeInstanceOf(PluginDirectoryReadGrantError);
      await expect(rejected).rejects.toMatchObject({ code: "plugin-read-root-changed" });
      await expect(rejected).rejects.toBe(refusal);
      expect(state.spawn).not.toHaveBeenCalled();
    } finally {
      closePins.mockRestore();
    }
  });

  it("keeps a direct child denied if it becomes occupied before native start", async () => {
    const deny = "D:\\work\\.agents";
    state.missing.add(deny);
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
      allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite: ["D:\\work"],
      denyRead: [], denyWrite: [deny], requiredWriteDenies: [deny], protectedFloor: [],
    }), assertStillValid: state.validate });
    state.lease.mockImplementationOnce(async () => {
      state.missing.delete(deny);
      return { url: "http://127.0.0.1:43210", close: state.close };
    });
    const holder = await spawnMxcConfinedChild(spec());
    expect(state.lease).toHaveBeenCalledOnce();
    expect(state.spawn.mock.calls[0]?.[0].filesystem.deniedPaths).toContain(deny);
    await holder.release();
    expect(state.close).toHaveBeenCalledOnce();
  });

  it("refuses a vacant deny whose parent is missing or is a write root nested in another write grant", () => {
    state.missing.add("D:\\work\\.ave");
    expect(() => assertMxcNoWritableDenyAncestorExposure({ readwrite: ["D:\\work"], denied: ["D:\\work\\.ave\\commands"] }))
      .toThrow(expect.objectContaining({ code: "writable-deny-ancestor", denied: "D:\\work\\.ave\\commands", grant: "D:\\work" }));
    state.missing.add("D:\\work\\sub\\.agents");
    expect(() => assertMxcNoWritableDenyAncestorExposure({ readwrite: ["D:\\work\\sub", "D:\\work"], denied: ["D:\\work\\sub\\.agents"] }))
      .toThrow(expect.objectContaining({ code: "writable-deny-ancestor", denied: "D:\\work\\sub\\.agents" }));
    expect(() => assertMxcNoWritableDenyAncestorExposure({ readwrite: ["D:\\work\\sub"], denied: ["D:\\work\\sub\\.agents"] })).not.toThrow();
  });

  it("refuses an existing direct child of a write root nested in another write grant by admitted spelling", () => {
    const root = "D:\\alias";
    const deny = "D:\\alias\\private";
    state.junctions.set(root, "D:\\work\\sub");
    expect(() => assertMxcNoWritableDenyAncestorExposure({ readwrite: [root, "D:\\work"], denied: [deny] }))
      .toThrow(expect.objectContaining({ code: "writable-deny-ancestor", denied: deny }));
    expect(() => assertMxcNoWritableDenyAncestorExposure({ readwrite: [root], denied: [deny] })).not.toThrow();
  });

  it.each([
    ["read-only coverage", "D:\\read\\private", ["D:\\read"]],
    ["a disjoint write grant with a shared prefix", "D:\\work-other\\private", ["D:\\work-other"]],
  ] as const)("allows an emitted deny with %s", async (_case, deny, coveringRead) => {
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
      allowRead: ["C:\\runtime", "C:\\Windows", ...coveringRead], allowWrite: ["D:\\work"],
      denyRead: [deny], denyWrite: [], protectedFloor: [],
    }), assertStillValid: state.validate });
    const holder = await spawnMxcConfinedChild(spec());
    expect(state.spawn.mock.calls[0]?.[0].filesystem.deniedPaths).toContain(deny);
    await holder.release();
  });

  it.each(["writer", "reader"] as const)("refuses a second holder that overlaps a denied subtree (%s first)", async first => {
    const readerRoot = "D:\\reader";
    const reader = { ...spec(), cwd: readerRoot, home: win32.join(readerRoot, "home"), temp: win32.join(readerRoot, "temp"),
      allowWrite: [readerRoot], filesystemOwnership: { readRoots: [], writeRoots: [readerRoot], hostStorageRoots: [] } };
    const launchReader = () => {
      state.admit.mockReturnValueOnce({ model: mxcPolicyModel({
        allowRead: ["C:\\runtime", "C:\\Windows", "D:\\work"], allowWrite: [readerRoot],
        denyRead: ["D:\\work\\private"], denyWrite: [], protectedFloor: [],
      }), assertStillValid: state.validate });
      return spawnMxcConfinedChild(reader);
    };
    const launchWriter = () => spawnMxcConfinedChild(spec());
    const [start, overlap] = first === "writer" ? [launchWriter, launchReader] : [launchReader, launchWriter];
    const holder = await start();
    try {
      await expect(overlap()).rejects.toThrow(/Container path lies inside another live holder's writable root/);
      expect(state.spawn).toHaveBeenCalledTimes(1);
    } finally {
      await holder.release();
    }
  });

  it("withdraws the pending receiver gate when the shared backend evidence changes", async () => {
    const revoke = vi.fn();
    state.spawn.mockImplementationOnce(async (request, options) => {
      const unwatch = options.watchRelease?.(revoke);
      try {
        options.beforeSpawn();
        invalidateWindowsBackendEvidence("container");
        return { startEvidence: started(request), dispose: vi.fn().mockResolvedValue(undefined) };
      } finally { unwatch?.(); }
    });
    await expect(spawnMxcConfinedChild(spec())).rejects.toBeInstanceOf(MxcCapabilityUnavailableError);
    expect(revoke).toHaveBeenCalledOnce();
  });

  it("reuses three ownership scopes without dropping repeated grant observations before creation", async () => {
    const run = async (available: boolean) => {
      const requests: string[] = [];
      const scopes = new Set<object>();
      const runtime = {};
      let active: object | undefined;
      const scoped = <T>(session: object | undefined, check: () => T): T => {
        const previous = active;
        active = session;
        try { return check(); } finally { active = previous; }
      };
      const makeScope = pathFacts.createWindowsPinScope;
      const entry = vi.spyOn(pathFacts, "getWindowsPathFactsWorkerEntry").mockReturnValue(available ? import.meta.filename : undefined);
      const pins = vi.spyOn(pathFacts, "createWindowsPinScope").mockImplementation((signal, owner, worker) => {
        const scope = makeScope(signal, owner, worker);
        const checkCurrent = scope.run.bind(scope);
        scope.run = check => checkCurrent(() => scoped(worker ? scope : undefined, check));
        return scope;
      });
      const warm = vi.spyOn(pathFacts, "withWindowsRuntimePathFacts").mockImplementation(
        (check, worker = entry()) => scoped(worker ? runtime : undefined, check),
      );
      const observe = (path: string) => {
        scopes.add(active ?? {});
        requests.push(path);
      };
      const validate = () => {
        observe("D:\\work");
        observe("C:\\runtime");
        observe("D:\\work");
      };
      const admission = state.admit.getMockImplementation();
      if (!admission) throw new Error("Missing fixture admission");
      state.admit.mockImplementationOnce(() => {
        observe("C:\\Windows");
        validate();
        return admission();
      });
      state.validate.mockImplementation(validate);
      state.lease.mockImplementationOnce(async (_token, check, options) => {
        check();
        await Promise.resolve();
        check();
        await options.beforePublish();
        check();
        return { url: "http://127.0.0.1:43210", port: 43210, close: state.close };
      });
      try {
        const result = { requests: [] as string[], scopes: 0 };
        const holder = await spawnMxcConfinedChild({ ...spec(), beforeCreate: async () => {
          result.requests = [...requests];
          result.scopes = scopes.size;
        } });
        await holder.release();
        return result;
      } finally {
        entry.mockRestore();
        pins.mockRestore();
        warm.mockRestore();
      }
    };
    const direct = await run(false);
    const shared = await run(true);
    expect(direct.requests).toEqual(["C:\\Windows", ...Array(7).fill(["D:\\work", "C:\\runtime", "D:\\work"]).flat()]);
    expect(direct.scopes).toBe(direct.requests.length);
    expect(shared.requests).toEqual(direct.requests);
    expect(shared.scopes).toBe(3);
  });

  it("requests fresh local facts on publication even with an active runtime worker", async () => {
    await pathFacts._retireWindowsRuntimePathFactsForTest(new AbortController().signal);
    const mainDir = mkdtempSync(join(tmpdir(), "ave-publication-"));
    const path = join(mainDir, "grant");
    const paths = runtimePaths.getRuntimePaths();
    const lookup = vi.spyOn(runtimePaths, "getRuntimePaths").mockReturnValue({ ...paths, mainDir });
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", "fixture");
    const start = vi.spyOn(pathFactsJob, "startWindowsBootPathFactsProcess");
    const observe = vi.spyOn(localFacts, "readLocalWindowsFacts");
    const relay = vi.spyOn(egressRelay, "openEgressRelay");
    const proxy = vi.spyOn(proxyListener, "openInvocationProxyListener");
    try {
      // Run the production worker and session with fixture jobs on both sides of the channel.
      const entry = pathFacts.getWindowsPathFactsWorkerEntry();
      if (!entry) throw new Error("Missing fixture worker entry");
      setProcessPlatform(ORIGINAL_PLATFORM);
      await build({
        entryPoints: ["src/main/windows-boot-path-facts-worker-main.ts"], outfile: entry,
        bundle: true, platform: "node", format: "esm", packages: "external",
        plugins: [{
          name: "fixture-pipe",
          setup(builder) {
            builder.onResolve({ filter: /^\.\/path-facts-job\.js$/ }, () => ({
              path: join(import.meta.dirname, "../../__tests__/support/windows-path-facts-job.ts"),
            }));
          },
        }],
      });
      setProcessPlatform("win32");
      const inspect = () => pathFacts.inspectWindowsBootPaths("helper", ["--pin", path], 4096,
        performance.now() + TOOL_TIMEOUT_POLICY.windowsAclRequestMs, new AbortController().signal,
        bytes => JSON.parse(Buffer.from(bytes).toString()) as GrantObservation, () => "verified-image");
      const warm = await inspect();
      if (!warm) throw new Error("Expected a warm runtime observation");
      expect(warm).toMatchObject({ path, exists: false });
      const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
      observe.mockImplementation((file, args) => {
        expect(file).toBe("helper");
        expect(args).toEqual(["--pin", path]);
        return Buffer.from(JSON.stringify({ path, exists: fs.existsSync(path) }));
      });
      const read = () => pathFacts.readWindowsBootPathFacts("helper", ["--pin", path], 4096,
        bytes => JSON.parse(Buffer.from(bytes).toString()) as Pick<GrantObservation, "path" | "exists">, () => "verified-image");
      const { openMxcEgressLease } = await vi.importActual<typeof import("../egress-host-listener.js")>("../egress-host-listener.js");
      state.lease.mockImplementationOnce((token, check, options) => openMxcEgressLease(token, check, {
        ...options, beforePublish: async () => {
          await options.beforePublish();
          writeFileSync(path, "granted");
        },
      }));
      const observations: ReturnType<typeof read>[] = [];
      const registered = vi.fn();
      relay.mockResolvedValueOnce({
        port: 43209, proxyAuthorization: "fixture", recordRefusal: vi.fn(), close: state.close,
        registerPort(port) {
          registered(port, observations.at(-1));
          state.validate.mockReset();
        },
      });
      proxy.mockImplementationOnce(async () => {
        // The grant changes between the last lease check and the publication check.
        state.validate.mockImplementation(() => { observations.push(read()); });
        return { url: "http://127.0.0.1:43210", port: 43210, close: state.close };
      });
      const holder = await spawnMxcConfinedChild(spec());
      await holder.release();
      expect(observations).toEqual([{ path, exists: false }, { path, exists: true }]);
      expect(registered).toHaveBeenCalledExactlyOnceWith(43210, { path, exists: true });
      expect(observe).toHaveBeenCalledTimes(2);
      expect(await inspect()).toEqual({ threadId: warm.threadId, id: warm.id + 1, path, exists: true });
      expect(start).toHaveBeenCalledOnce();
    } finally {
      observe.mockRestore();
      proxy.mockRestore();
      relay.mockRestore();
      start.mockRestore();
      lookup.mockRestore();
      await pathFacts._retireWindowsRuntimePathFactsForTest(new AbortController().signal);
      await cleanupTmpDir(mainDir);
    }
  });

  it("revalidates the caller's and the admitted filesystem in one decision per launch pass", async () => {
    const owner = {};
    const seen: Array<[string, unknown]> = [];
    state.validate.mockImplementation(() => { seen.push(["admitted", decisionMemo(owner)]); });
    const child = await spawnMxcConfinedChild({ ...spec(), assertStillValid: () => { seen.push(["caller", decisionMemo(owner)]); } });
    await child.release();
    // Admission, native creation and the native start's end are each one pass over the caller's and the admitted checks.
    const passes = seen.slice(-6);
    expect(passes.map(([check]) => check)).toEqual(["caller", "admitted", "caller", "admitted", "caller", "admitted"]);
    for (let pass = 0; pass < 6; pass += 2) expect(passes[pass]?.[1]).toBe(passes[pass + 1]?.[1]);
  });

  it("carries a reviewed plugin hostDirectory certs read through the admitted rank", async () => {
    const home = "C:\\ave";
    const homeSpy = vi.spyOn(aveHome, "aveHome").mockReturnValue(home);
    try {
      const floorPierces = declaredHostDirectoryFloorPierces({
        read: [{ kind: "hostDirectory", segments: ["certs"], why: "Read approved certificate roots" }],
      });
      const certs = win32.join(home, "certs");
      const sessions = win32.join(home, "sessions");
      const nestedDeny = win32.join(certs, "private");
      const allowRead = [...spec().allowRead ?? [], ...floorPierces, sessions];
      state.admit.mockImplementationOnce((input) => ({
        model: mxcPolicyModel({ allowRead: input.allowRead, allowWrite: input.allowWrite, denyRead: [], denyWrite: [],
          protectedFloor: [home, certs, sessions, nestedDeny], floorPierces: [...input.floorPierces, sessions] }),
        assertStillValid: state.validate,
      }));
      const child = await spawnMxcConfinedChild({ ...spec(), allowRead, floorPierces });
      expect(state.admit.mock.calls[0]?.[0].floorPierces).toEqual(floorPierces);
      expect(state.pierceNotices).toHaveBeenCalledExactlyOnceWith(floorPierces);
      const filesystem = state.spawn.mock.calls[0]?.[0].filesystem;
      expect(filesystem.readonlyPaths).toContain(certs);
      expect(filesystem.readonlyPaths).not.toContain(sessions);
      expect(filesystem.deniedPaths).toContain(nestedDeny);
      await child.release();
    } finally {
      homeSpy.mockRestore();
    }
  });

  it("leaves the read deny notice for a plugin child to the plugin runtime", async () => {
    const child = await spawnMxcConfinedChild({
      ...spec(),
      egressOwner: { kind: "worker", role: "plugin-child", pluginId: "sample" },
    });
    expect(state.pierceNotices).not.toHaveBeenCalled();
    await child.release();
  });

  it("binds exactly one egress lease and releases only after owned termination", async () => {
    const before = liveEgressInvocationCount();
    const result = await spawnMxcConfinedChild(spec());
    expect(result.confinement).toBe("windows-mxc");
    expect(state.lease).toHaveBeenCalledTimes(1);
    expect(state.spawn).toHaveBeenCalledTimes(1);
    expect(state.validate).toHaveBeenCalledTimes(3);
    expect(state.close).not.toHaveBeenCalled();
    expect(liveEgressInvocationCount()).toBe(before + 1);
    await result.release();
    await result.release();
    expect(result.process.dispose).toHaveBeenCalledTimes(1);
    expect(state.close).toHaveBeenCalledTimes(1);
    expect(liveEgressInvocationCount()).toBe(before);
    const [request] = state.spawn.mock.calls[0]!;
    expect(request.network.runtimeConfig).toEqual({ networkProxy: "http://127.0.0.1:43210" });
  });

  it("refuses unmigrated workers before any listener or native spawn", async () => {
    await expect(spawnMxcConfinedChild({ ...spec(), workerTransport: undefined })).rejects.toMatchObject({ code: "worker-transport-unsupported" });
    expect(state.spawn).not.toHaveBeenCalled();
    expect(state.lease).not.toHaveBeenCalled();
    expect(state.plan.selectedBackend).toBe("mxc");
  });

  it("admits an output-only worker over the container pipes", async () => {
    const result = await spawnMxcConfinedChild({ ...spec(), workerTransport: "output-only-v1" });
    expect(state.spawn).toHaveBeenCalledTimes(1);
    await result.release();
  });

  it("refuses a legacy child adapter beneath an admitted container backend", async () => {
    await expect(spawnConfinedChild({ ...spec() })).rejects.toBeInstanceOf(WorkerTransportUnsupportedError);
    expect(state.spawn).not.toHaveBeenCalled();
    expect(state.lease).not.toHaveBeenCalled();
  });

  it.each(["checking", "rejected"])("refuses legacy starts while readiness is %s", async (readiness) => {
    state.plan = { selectedBackend: "none", readiness };
    await expect(spawnConfinedChild({ ...spec() })).rejects.toThrow("readiness");
    expect(state.lease).not.toHaveBeenCalled();
  });

  it("releases failed starts and never retries a selected backend", async () => {
    const before = liveEgressInvocationCount();
    state.spawn.mockRejectedValueOnce(new Error("native start failed"));
    await expect(spawnMxcConfinedChild(spec())).rejects.toThrow("native start failed");
    expect(state.spawn).toHaveBeenCalledTimes(1);
    expect(state.close).toHaveBeenCalledOnce();
    expect(liveEgressInvocationCount()).toBe(before);
    expect(state.plan.selectedBackend).toBe("mxc");
  });

  describe("per-start admission on the holder's own start", () => {
    it("refuses and stops a holder whose ready frame carried no start evidence", async () => {
      const before = liveEgressInvocationCount();
      const dispose = startWith(() => undefined);
      await expect(spawnMxcConfinedChild(spec())).rejects.toThrow(/no ready-frame evidence/);
      // Refused after native creation: stopped, endpoint released, and no second start on any backend.
      expect(dispose).toHaveBeenCalledOnce();
      expect(state.spawn).toHaveBeenCalledTimes(1);
      expect(state.close).toHaveBeenCalledOnce();
      expect(liveEgressInvocationCount()).toBe(before);
      expect(liveMxcHolderWritableRoots()).toEqual([]);
    });

    it("refuses and stops a holder that presents another holder's start evidence", async () => {
      const before = liveEgressInvocationCount();
      const other = await spawnMxcConfinedChild(spec());
      const borrowed = (await state.spawn.mock.results.at(0)?.value)?.startEvidence;
      expect(borrowed).toBeDefined();
      await other.release();
      admitWrites("D:\\child");
      const dispose = startWith(() => borrowed);
      await expect(spawnMxcConfinedChild({ ...siblingChild(other), parent: undefined })).rejects.toThrow(/another holder's start/);
      expect(dispose).toHaveBeenCalledOnce();
      expect(liveEgressInvocationCount()).toBe(before);
    });

    it.each([
      ["installedPayloadVerified", "runtime-unavailable"],
      ["baseContainerReady", "runtime-unavailable"],
      ["exactRequestAccepted", "request-rejected"],
      ["uiEnabledRuntimeStarted", "runtime-start-failed"],
      ["ancestorQueriesSupported", "ancestor-policy-unsupported"],
    ] as const)("refuses and stops a holder whose start did not observe %s", async (field, reason) => {
      const before = liveEgressInvocationCount();
      const dispose = startWith((request) => started(request, { ...START, [field]: false }));
      const refusal: unknown = await spawnMxcConfinedChild(spec()).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(MxcCapabilityUnavailableError);
      expect(String(refusal)).toContain(`Native admission readiness failed: ${reason}`);
      expect(dispose).toHaveBeenCalledOnce();
      expect(state.spawn).toHaveBeenCalledTimes(1);
      expect(liveEgressInvocationCount()).toBe(before);
    });

    it("refuses at the readiness deadline, cancels its own start and leaves the backend plan as it was", async () => {
      vi.useFakeTimers();
      const before = liveEgressInvocationCount();
      const plan = state.plan;
      const dispose = vi.fn().mockResolvedValue(undefined);
      let startSignal: AbortSignal | undefined;
      state.spawn.mockImplementationOnce((_request, options) => new Promise((_resolve, reject) => {
        options.onOwned({ id: 47, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
          completion: new Promise(() => {}), startEvidence: undefined, dispose });
        options.beforeSpawn();
        startSignal = options.signal;
        options.signal.addEventListener("abort", () => reject(new Error("start cancelled")), { once: true });
      }));
      const refusal = spawnMxcConfinedChild(spec()).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mxcExtensionReadinessMs - 1);
      expect(startSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const error = await refusal;
      expect(error).toBeInstanceOf(MxcCapabilityUnavailableError);
      expect(String(error)).toContain("readiness-deadline");
      expect(startSignal?.aborted).toBe(true);
      expect(dispose).toHaveBeenCalledOnce();
      expect(state.spawn).toHaveBeenCalledTimes(1);
      expect(state.plan).toBe(plan);
      expect(liveEgressInvocationCount()).toBe(before);
    });


    it("disposes the native process when the caller's signal aborts after admission", async () => {
      const before = liveEgressInvocationCount();
      const controller = new AbortController();
      const result = await spawnMxcConfinedChild({ ...spec(), signal: controller.signal });
      expect(result.process.dispose).not.toHaveBeenCalled();
      controller.abort();
      await vi.waitFor(() => expect(state.close).toHaveBeenCalledOnce());
      expect(result.process.dispose).toHaveBeenCalledOnce();
      expect(liveEgressInvocationCount()).toBe(before);
      expect(liveMxcHolderWritableRoots()).toEqual([]);
    });

    it("runs the adapter's request check on a snapshot before the start", async () => {
      const assertRequest = vi.fn((request: { command: string }) => { request.command = "mutated"; });
      const result = await spawnMxcConfinedChild({ ...spec(), assertRequest });
      expect(assertRequest).toHaveBeenCalledOnce();
      expect(state.spawn.mock.lastCall?.[0].command).toMatch(/runtime\.exe/u);
      await result.release();
      await expect(spawnMxcConfinedChild({ ...spec(), assertRequest: () => { throw new Error("not the planned launch"); } }))
        .rejects.toThrow("not the planned launch");
      expect(state.spawn).toHaveBeenCalledTimes(1);
    });
  });

  it("stops a native process invalidated while startup was pending", async () => {
    const before = liveEgressInvocationCount();
    const validate = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => {}).mockImplementationOnce(() => {})
      .mockImplementationOnce(() => { throw new Error("holder revoked"); });
    await expect(spawnMxcConfinedChild({ ...spec(), assertStillValid: validate })).rejects.toThrow("holder revoked");
    const child = await state.spawn.mock.results[0]!.value;
    expect(child.dispose).toHaveBeenCalledOnce();
    expect(state.close).toHaveBeenCalledOnce();
    expect(liveEgressInvocationCount()).toBe(before);
  });

  it("retains a quarantined endpoint while native cleanup remains unverified", async () => {
    const before = liveEgressInvocationCount();
    const result = await spawnMxcConfinedChild(spec());
    vi.mocked(result.process.dispose).mockRejectedValue(new MxcProcessCleanupError("death unverified"));
    await expect(result.release()).rejects.toThrow("unverified");
    expect(state.close).not.toHaveBeenCalled();
    expect(liveEgressInvocationCount()).toBe(before + 1);
    await expect(drainMxcHolderLifetimes()).rejects.toThrow("unverified");
    expect(state.close).not.toHaveBeenCalled();
    // Fixture teardown only: the real native primitive retains its cached failure.
    vi.mocked(result.process.dispose).mockResolvedValue(undefined);
    await drainMxcHolderLifetimes();
    expect(state.close).toHaveBeenCalledOnce();
    expect(liveEgressInvocationCount()).toBe(before);
  });

  it("binds descendants to a live parent and stops the tree before releasing its endpoint", async () => {
    const before = liveEgressInvocationCount();
    const parent = await spawnMxcConfinedChild(spec());
    admitWrites("D:\\child");
    const child = await spawnMxcConfinedChild(siblingChild(parent));
    await parent.release();
    expect(parent.process.dispose).toHaveBeenCalledOnce();
    expect(child.process.dispose).toHaveBeenCalledOnce();
    expect(liveEgressInvocationCount()).toBe(before);
    await expect(spawnMxcConfinedChild({ ...spec(), parent })).rejects.toThrow("parent backend");
  });

  it("refuses an unrecognized parent even when the global backend is ready", async () => {
    const parent = { confinement: "windows-mxc", release: vi.fn() } as unknown as Awaited<ReturnType<typeof spawnMxcConfinedChild>>;
    await expect(spawnMxcConfinedChild({ ...spec(), parent })).rejects.toThrow("parent backend");
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("revokes descendant authorization while its receiver frame is held", async () => {
    const parent = await spawnMxcConfinedChild(spec());
    let authorized!: () => void;
    let receive!: () => void;
    const authorization = new Promise<void>(resolve => { authorized = resolve; });
    const delivery = new Promise<void>(resolve => { receive = resolve; });
    const spawnSdk = vi.fn();
    state.spawn.mockImplementationOnce(async (request, options) => {
      let released = true;
      const unwatch = options.watchRelease(() => { released = false; });
      try {
        options.beforeSpawn();
        authorized();
        await delivery;
        if (!released) throw new Error("Receiver authorization revoked");
        spawnSdk();
        return { startEvidence: started(request), dispose: vi.fn().mockResolvedValue(undefined) };
      } finally { unwatch(); }
    });
    admitWrites("D:\\child");
    const pending = spawnMxcConfinedChild(siblingChild(parent)).catch((error: unknown) => error);
    await authorization;
    const release = parent.release();
    await Promise.resolve();
    receive();
    await pending;
    await release;
    expect(spawnSdk).not.toHaveBeenCalled();
  });

  it("awaits an authorized but unpublished descendant before reporting parent termination", async () => {
    const before = liveEgressInvocationCount();
    const parent = await spawnMxcConfinedChild(spec());
    let authorized!: () => void, returnNative!: () => void, establishDeath!: () => void;
    const authorization = new Promise<void>((resolve) => { authorized = resolve; });
    const nativeReturned = new Promise<void>((resolve) => { returnNative = resolve; });
    const death = new Promise<void>((resolve) => { establishDeath = resolve; });
    state.spawn.mockImplementationOnce(async (_request, options) => {
      const child = { id: 43, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        completion: new Promise(() => {}), startEvidence: started(_request), dispose: vi.fn(() => death) };
      options.onOwned(child); options.beforeSpawn(); authorized();
      await nativeReturned;
      return child;
    });
    admitWrites("D:\\child");
    const pendingChild = spawnMxcConfinedChild(siblingChild(parent)).then(() => null, (error: unknown) => error);
    await authorization;
    let parentReleased = false;
    const release = parent.release().then(() => { parentReleased = true; });
    await Promise.resolve(); await Promise.resolve();
    expect(parentReleased).toBe(false);
    returnNative();
    await Promise.resolve(); await Promise.resolve();
    expect(parentReleased).toBe(false);
    establishDeath();
    expect(await pendingChild).toBeInstanceOf(Error);
    await release;
    expect(liveEgressInvocationCount()).toBe(before);
  });

  it("refuses a legacy plugin-child adapter with the holder-neutral native-entry error", async () => {
    const pluginOwner = { kind: "plugin", role: "child", pluginId: "sample", instanceId: "main" } as unknown as MxcConfinedChildSpec["egressOwner"];
    await expect(spawnConfinedChild({ ...spec(), egressOwner: pluginOwner }))
      .rejects.toBeInstanceOf(MxcNativeEntryRequiredError);
    expect(state.lease).not.toHaveBeenCalled();
  });
});

describe("the container runtime root", () => {
  const RUNTIME_ROOT = String.raw`C:\ave-cache\mxc-runtime`;
  const STAGING = String.raw`C:\ave-cache\mxc-runtime\staging\0123456789abcdef0123456789abcdef`;
  const WORK = String.raw`D:\work`;
  // A holder laid out as its adapters lay it out: HOME and temp in its own staging directory under the root.
  function staged(cwd: string, writes = [WORK, STAGING]): MxcConfinedChildSpec {
    return { ...spec(), cwd, home: String.raw`${STAGING}\home`, temp: String.raw`${STAGING}\temp`, allowWrite: writes,
      filesystemOwnership: { readRoots: [], writeRoots: writes, hostStorageRoots: [] } };
  }

  it("withdraws the ready plan when the root is lost before holder preparation", async () => {
    const before = liveEgressInvocationCount();
    state.realPlan = true;
    setWindowsSandboxSubstrate(windowsSubstrateFor({
      shellRequested: false, workerRequested: true, windowsBuild: null,
      mxc: { state: "available" }, extensionMxc: { state: "available" },
    }, "proxy-only"));
    expect(getExtensionBackendPlan()).toMatchObject({ readiness: "ready" });
    state.startRoot.mockImplementationOnce(() => { throw new MxcRuntimeRootError("Runtime root was removed"); });
    await expect(spawnMxcConfinedChild(spec())).rejects.toMatchObject({ code: "extension-readiness-refused" });
    expect(getExtensionBackendPlan()).toMatchObject({ readiness: "rejected", reason: "request-rejected" });
    expect(state.admit).not.toHaveBeenCalled();
    expect(state.lease).not.toHaveBeenCalled();
    expect(state.spawn).not.toHaveBeenCalled();
    expect(liveEgressInvocationCount()).toBe(before);
  });

  it.each([
    ["the root itself", RUNTIME_ROOT],
    ["another holder's staging", String.raw`C:\ave-cache\mxc-runtime\staging\fedcba9876543210fedcba9876543210\home`],
    ["its own temp", String.raw`${STAGING}\temp`],
    ["the HOME parent spelled in another case", String.raw`C:\AVE-CACHE\MXC-RUNTIME\HOMES`],
    ["a junction into the root", String.raw`D:\work\link\homes`],
    ["the staging parent", String.raw`C:\ave-cache\mxc-runtime\staging`],
    ["a directory below its own HOME", String.raw`${STAGING}\home\work`],
  ])("refuses a working directory inside it: %s", async (_case, cwd) => {
    state.junctions.set(String.raw`D:\work\link`, RUNTIME_ROOT);
    const before = liveEgressInvocationCount();
    await expect(spawnMxcConfinedChild(staged(cwd))).rejects.toThrow(/working directory is inside the sandbox runtime root/u);
    expect(state.admit).not.toHaveBeenCalled();
    expect(state.spawn).not.toHaveBeenCalled();
    expect(liveEgressInvocationCount()).toBe(before);
  });

  it.each([
    ["its own HOME, the default", String.raw`${STAGING}\home`],
    ["a sibling of the root", String.raw`C:\ave-cache\mxc-runtime-other`],
    ["the workspace", WORK],
  ])("admits a working directory outside it, or %s", async (_case, cwd) => {
    const writes = [...new Set([WORK, STAGING, ...cwd.startsWith(STAGING) ? [] : [cwd]])];
    admitWrites(...writes);
    const result = await spawnMxcConfinedChild(staged(cwd, writes));
    expect(state.spawn).toHaveBeenCalledOnce();
    expect(state.spawn.mock.calls[0]?.[0].workingDirectory).toBe(cwd);
    await result.release();
  });

  it("refuses its own HOME by name once it is no longer the directory issued, and asks with this launch's HOME", async () => {
    state.issuedHome.mockReturnValueOnce(false);
    const home = String.raw`${STAGING}\home`;
    await expect(spawnMxcConfinedChild(staged(home))).rejects.toThrow(/working directory is inside the sandbox runtime root/u);
    expect(state.issuedHome).toHaveBeenCalledWith(home, home);
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("refuses with the named reason, before admission, egress or the native spawn, once its HOME or a parent of it was replaced", async () => {
    const { SandboxHomeUnavailableError } = await import("../sandbox-home-registry.js");
    state.homeInPlace.mockImplementationOnce(() => { throw new SandboxHomeUnavailableError(new Error("replaced")); });
    const before = liveEgressInvocationCount();
    const home = String.raw`${STAGING}\home`;
    await expect(spawnMxcConfinedChild(staged(WORK))).rejects.toMatchObject({ code: "sandbox-home-unavailable" });
    expect(state.homeInPlace).toHaveBeenCalledWith(home);
    expect(state.admit).not.toHaveBeenCalled();
    expect(state.spawn).not.toHaveBeenCalled();
    expect(liveEgressInvocationCount()).toBe(before);
  });
});

describe("the HOME a confined child writes", () => {
  const RUNTIME_ROOT = String.raw`C:\ave-cache\mxc-runtime`;
  const STAGING = String.raw`C:\ave-cache\mxc-runtime\staging\0123456789abcdef0123456789abcdef`;
  const HOME = `${STAGING}\\home`;
  const WORK = String.raw`D:\work`;
  const staged = (): MxcConfinedChildSpec => ({ ...spec(), cwd: WORK, home: HOME, temp: `${STAGING}\\temp`,
    allowWrite: [WORK, STAGING], stagingRoot: STAGING,
    filesystemOwnership: { readRoots: [], writeRoots: [WORK, STAGING], hostStorageRoots: [] } });
  const withNested = (nested: string) => [{ path: RUNTIME_ROOT, stateClass: "container-runtime" as const },
    { path: nested, stateClass: "container-runtime" as const }];
  afterEach(() => {
    state.declared.mockReset();
    state.declared.mockReturnValue([{ path: RUNTIME_ROOT, stateClass: "container-runtime" }]);
    state.liveHome.mockReset();
    state.liveHome.mockImplementation((issued) => issued?.home);
  });

  it("admits its issued HOME beneath its own staging root, waiving only the runtime root around it", async () => {
    admitWrites(WORK, STAGING);
    const result = await spawnMxcConfinedChild(staged());
    expect(state.spawn).toHaveBeenCalledOnce();
    await result.release();
  });

  it.each([
    ["holds", `${HOME}\\AppData\\Local\\sandbox-runtime`],
    ["is", HOME],
  ])("refuses a HOME that %s other declared state, before admission, egress or the native spawn", async (_case, nested) => {
    state.declared.mockReturnValue(withNested(nested));
    const before = liveEgressInvocationCount();
    await expect(spawnMxcConfinedChild(staged())).rejects.toMatchObject({ code: "confinement-state-write-grant", path: HOME, reason: "container-runtime" });
    expect(state.admit).not.toHaveBeenCalled();
    expect(state.spawn).not.toHaveBeenCalled();
    expect(liveEgressInvocationCount()).toBe(before);
  });

  it("checks the HOME again before the native spawn", async () => {
    admitWrites(WORK, STAGING);
    state.lease.mockImplementationOnce(async () => {
      state.declared.mockReturnValue(withNested(`${HOME}\\AppData`));
      return { url: "http://127.0.0.1:43210", port: 43210, close: state.close };
    });
    const native = vi.fn();
    state.spawn.mockImplementationOnce(async (_request, options) => { options.beforeSpawn(); native(); });
    await expect(spawnMxcConfinedChild(staged())).rejects.toMatchObject({ code: "confinement-state-write-grant", path: HOME, reason: "container-runtime" });
    expect(native).not.toHaveBeenCalled();
  });

  it.each([
    ["never issued", () => { state.liveHome.mockReturnValue(undefined); }, {}],
    ["outside its own staging root", () => undefined, { stagingRoot: `${RUNTIME_ROOT}\\staging\\fedcba9876543210fedcba9876543210` }],
  ])("refuses a HOME inside the runtime root that is %s", async (_case, arrange, override) => {
    arrange();
    await expect(spawnMxcConfinedChild({ ...staged(), ...override })).rejects.toThrow(/HOME inside the sandbox runtime root is not the one issued/u);
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("refuses the start before the native spawn once the HOME issuance it holds lapses", async () => {
    admitWrites(WORK, STAGING);
    state.lease.mockImplementationOnce(async () => {
      state.liveHome.mockImplementation(() => { throw new Error("Container HOME is no longer the one issued to this launch"); });
      return { url: "http://127.0.0.1:43210", port: 43210, close: state.close };
    });
    const native = vi.fn();
    state.spawn.mockImplementationOnce(async (_request, options) => { options.beforeSpawn(); native(); });
    await expect(spawnMxcConfinedChild(staged())).rejects.toThrow(/no longer the one issued/u);
    expect(native).not.toHaveBeenCalled();
  });
});

describe("live holder writable roots for adapters", () => {
  it("lists an owned holder's writable roots until verified termination", async () => {
    const result = await spawnMxcConfinedChild(spec());
    expect(liveMxcHolderWritableRoots()).toContain("D:\\work");
    await result.release();
    expect(liveMxcHolderWritableRoots()).not.toContain("D:\\work");
  });
});

describe("plan identity across substrate republication", () => {
  const inputs: WindowsSandboxPlanInputs = { shellRequested: true, workerRequested: true, mxc: { state: "checking" },
    extensionMxc: { state: "available" }, windowsBuild: "26100" };

  it.each(["available", "unavailable"] as const)("lets a live MXC parent admit children after the shell probe settles %s", async (settledState) => {
    state.realPlan = true;
    const first = windowsSubstrateFor(inputs, "proxy-only");
    setWindowsSandboxSubstrate(first);
    const parent = await spawnMxcConfinedChild(spec());
    const settled = windowsSubstrateFor({ ...inputs, mxc: settledState === "available" ? { state: "available" } : { state: "unavailable", reason: "probe-failed" } }, "proxy-only");
    setWindowsSandboxSubstrate(settled, settled.shells === "mxc" ? mxcShellCapability() : undefined);
    admitWrites("D:\\child");
    const child = await spawnMxcConfinedChild(siblingChild(parent));
    expect(child.confinement).toBe("windows-mxc");
    await parent.release();
  });

  it("still refuses a child once the plan content actually changes", async () => {
    state.realPlan = true;
    setWindowsSandboxSubstrate(windowsSubstrateFor(inputs, "proxy-only"));
    const parent = await spawnMxcConfinedChild(spec());
    // A content change is a new selection: the old tree may not grow under it.
    setWindowsSandboxSubstrate(windowsSubstrateFor({ ...inputs, extensionMxc: { state: "unavailable", reason: "runtime-start-failed" } }, "proxy-only"));
    await expect(spawnMxcConfinedChild(siblingChild(parent))).rejects.toThrow(/not ready|has not admitted|no longer admitted/);
    await parent.release();
  });
});

describe("co-holder nesting and executable identity", () => {
  it("refuses a descendant whose paths lie strictly inside the parent's writable root", async () => {
    const parent = await spawnMxcConfinedChild(spec());
    // Junction-swap scenario: the parent can rewrite D:\work\models between the final check and the SDK open.
    admitWrites("D:\\work\\models");
    await expect(spawnMxcConfinedChild({ ...siblingChild(parent), allowWrite: ["D:\\work\\models"],
      filesystemOwnership: { readRoots: [], writeRoots: ["D:\\work\\models", "D:\\child"], hostStorageRoots: [] } }))
      .rejects.toThrow(/another live holder's writable root/);
    expect(state.spawn).toHaveBeenCalledTimes(1);
    await parent.release();
  });

  it("allows an equal pinned writable root shared with the parent when neither HOME nor temp lies inside it", async () => {
    // HOME/temp are never shareable, so the parent keeps them in its own staging root beside the shared one.
    admitWrites("D:\\work", "D:\\parent-stage");
    const parent = await spawnMxcConfinedChild({ ...spec(), home: "D:\\parent-stage\\home", temp: "D:\\parent-stage\\temp",
      allowWrite: ["D:\\work", "D:\\parent-stage"],
      filesystemOwnership: { readRoots: [], writeRoots: ["D:\\work", "D:\\parent-stage"], hostStorageRoots: [] } });
    admitWrites("D:\\work", "D:\\child");
    const child = await spawnMxcConfinedChild({ ...siblingChild(parent), allowWrite: ["D:\\work", "D:\\child"],
      filesystemOwnership: { readRoots: [], writeRoots: ["D:\\work", "D:\\child"], hostStorageRoots: [] } });
    expect(child.confinement).toBe("windows-mxc");
    await parent.release();
  });

  it("refuses an equal shared root once any deny lands inside it, so descendants use sibling roots in practice", async () => {
    admitWrites("D:\\work", "D:\\parent-stage");
    const parent = await spawnMxcConfinedChild({ ...spec(), home: "D:\\parent-stage\\home", temp: "D:\\parent-stage\\temp",
      allowWrite: ["D:\\work", "D:\\parent-stage"],
      filesystemOwnership: { readRoots: [], writeRoots: ["D:\\work", "D:\\parent-stage"], hostStorageRoots: [] } });
    // The protected Git control is ranked read-only. Even so, a different holder cannot write above that dependency.
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({ allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite: ["D:\\work", "D:\\child"],
      denyRead: [], denyWrite: ["D:\\work\\.git"], protectedFloor: [] }), assertStillValid: state.validate });
    await expect(spawnMxcConfinedChild({ ...siblingChild(parent), allowWrite: ["D:\\work", "D:\\child"],
      filesystemOwnership: { readRoots: [], writeRoots: ["D:\\work", "D:\\child"], hostStorageRoots: [] } }))
      .rejects.toThrow(/Container path lies inside another live holder's writable root/);
    await parent.release();
  });

  it.each([
    ["a child of the shared root that both deny", "deny", "deny", true],
    ["a child only the second denies", "open", "deny", false],
    ["a child only the first denies", "deny", "open", false],
    ["an existing child both hold read-only", "read-only", "read-only", true],
    ["an existing child only the first holds read-only", "read-only", "open", false, "D:\\shared\\private"],
    ["an existing child only the second holds read-only", "open", "read-only", false, "D:\\shared\\private"],
    ["an existing child that another object replaced", "read-only", "read-only", false, "D:\\shared\\private", "replaced"],
  ] as const)("two programs on one writable root, with %s", async (_case, firstHolds, secondHolds, admitted, named?: string, between?: "replaced") => {
    const start = (name: string, holds: "open" | "deny" | "read-only", shared = "D:\\shared") => {
      const stage = `D:\\${name}-stage`;
      state.admit.mockReturnValueOnce({ model: mxcPolicyModel({ allowRead: ["C:\\runtime", "C:\\Windows"], allowWrite: [shared, stage],
        denyRead: holds === "deny" ? ["D:\\shared\\private"] : [], denyWrite: holds === "read-only" ? ["D:\\shared\\private"] : [], protectedFloor: [] }), assertStillValid: state.validate });
      return spawnMxcConfinedChild({ ...spec(), cwd: shared, home: `${stage}\\home`, temp: `${stage}\\temp`, allowWrite: [shared, stage],
        filesystemOwnership: { readRoots: [], writeRoots: [shared, stage], hostStorageRoots: [] } });
    };
    const first = await start("first", firstHolds);
    const refusal = /Container path lies inside another live holder's writable root/u;
    if (between === "replaced") state.replacedPaths.add("D:\\shared\\private");
    if (admitted) {
      const second = await start("second", secondHolds);
      // The same denied name does not admit a holder whose own root is another one.
      await expect(start("other", "open", "D:\\shared\\private")).rejects.toThrow(refusal);
      await expect(start("outer", "open", "D:\\")).rejects.toThrow();
      await second.release();
    } else {
      const error: unknown = await start("second", secondHolds).catch((cause: unknown) => cause);
      expect(String(error)).toMatch(refusal);
      expect(error instanceof MxcSharedNameError ? [error.denied, error.grant] : undefined)
        .toEqual(named === undefined ? undefined : [named, "D:\\shared"]);
    }
    await first.release();
  });

  it("refuses an unrelated holder nested in a live holder's roots and re-checks at the spawn boundary", async () => {
    const first = await spawnMxcConfinedChild(spec());
    admitWrites("D:\\child");
    await expect(spawnMxcConfinedChild({ ...siblingChild(first), parent: undefined, cwd: "D:\\work\\sub" }))
      .rejects.toThrow(/another live holder's writable root/);
    await first.release();
    // A holder still between admission and native creation is already registered: a holder whose root would contain
    // its paths is refused at admission, and the pending one still reaches native creation.
    let late: unknown;
    state.spawn.mockImplementationOnce(async (_request, options) => {
      const child = { id: 44, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        completion: new Promise(() => {}), startEvidence: started(_request), dispose: vi.fn().mockResolvedValue(undefined) };
      options.onOwned(child);
      admitWrites("D:\\outer");
      late = await spawnMxcConfinedChild({ ...siblingChild(first, "D:\\outer"), parent: undefined }).catch((error: unknown) => error);
      options.beforeSpawn();
      return child;
    });
    admitWrites("D:\\outer\\inner");
    const pending = await spawnMxcConfinedChild({ ...siblingChild(first, "D:\\outer\\inner"), parent: undefined });
    expect(late).toBeInstanceOf(Error);
    expect(String(late)).toMatch(/another live holder's writable root|HOME or temp/);
    await pending.release();
  });

  it("refuses an executable inside any live writable root, the holder's own included", async () => {
    await expect(spawnMxcConfinedChild({ ...spec(), command: "D:\\work\\bin\\tool.exe" }))
      .rejects.toThrow(/executable lies inside a holder's writable root/);
    const parent = await spawnMxcConfinedChild(spec());
    admitWrites("D:\\child");
    await expect(spawnMxcConfinedChild({ ...siblingChild(parent), command: "D:\\work\\tool.exe" }))
      .rejects.toThrow(/executable lies inside a holder's writable root/);
    await parent.release();
  });

  it.each(["creating", "spend"] as const)("refuses changed managed Python evidence at %s", async (boundary) => {
    const parent = await spawnMxcConfinedChild(spec());
    admitWrites("D:\\child");
    const child = siblingChild(parent);
    const managedPython = { image: child.command, launcher: "C:\\runtime\\venv\\Scripts\\python.exe",
      sitePackages: "C:\\runtime\\venv\\Lib\\site-packages", assertCurrent: vi.fn() };
    const identity = (path: string) => mxcHeldImageIdentity("0x0000000000000007",
      `0x${createHash("md5").update(path.toLowerCase()).digest("hex")}`);
    const nativeCreate = vi.fn();
    state.spawn.mockImplementationOnce(async (request, options) => {
      expect(parseMxcHolderCommand(request.command)?.imageIdentity).toBe(identity(managedPython.image));
      expect(options.managedPythonImage).toBe(managedPython.image);
      expect(options.managedPythonImageSha256).toBe(createHash("sha256").update("fixture executable").digest("hex"));
      options.onLifecycle({
        type: "creating",
        imageChain: [{ path: BOOTSTRAP, identity: identity(BOOTSTRAP) }],
        originalImageChain: [{ path: managedPython.image, identity: boundary === "creating" ? "0".repeat(48) : identity(managedPython.image) }],
      });
      if (boundary === "spend") state.executableMtime = 2n;
      options.beforeSpawn();
      nativeCreate();
    });
    try {
      await expect(spawnMxcConfinedChild({ ...child, managedPython })).rejects.toMatchObject({ code: "managed-python-unverified" });
      expect(nativeCreate).not.toHaveBeenCalled();
    } finally { await parent.release(); }
  });

  it.each(["native change time", "mtime only"] as const)("refuses a same-path executable rewrite changing %s", async (changed) => {
    state.spawn.mockImplementationOnce(async (_request, options) => {
      const child = { id: 45, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        completion: new Promise(() => {}), startEvidence: started(_request), dispose: vi.fn().mockResolvedValue(undefined) };
      options.onOwned(child);
      if (changed === "native change time") state.executableStamp = 2n;
      else state.executableMtime = 2n;
      options.beforeSpawn();
      return child;
    });
    await expect(spawnMxcConfinedChild(spec())).rejects.toThrow(/does not match/);
  });

  it.runIf(process.platform === "win32")("claims the watched names as the last check before native creation, and refuses the start, naming the path, when the parent appeared since ranking", async () => {
    const children = ["D:\\work\\.ave\\commands", "D:\\work\\.ave\\hooks"];
    const claimed = () => watchedProtectedRows().filter(path => children.includes(path));
    const admitWatched = () => {
      state.missing.add("D:\\work\\.ave");
      state.admit.mockReturnValueOnce({ model: mxcPolicyModel({ allowRead: ["C:\\runtime", "C:\\Windows"],
        allowWrite: ["D:\\work"], denyRead: [], denyWrite: children, requiredWriteDenies: children, protectedFloor: [] }), assertStillValid: state.validate });
    };
    const spawnAfter = (beforeCheck: () => void) => state.spawn.mockImplementationOnce(async (request, options) => {
      const child = { id: 47, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        completion: new Promise(() => {}), startEvidence: started(request), dispose: vi.fn().mockResolvedValue(undefined) };
      options.onOwned(child);
      beforeCheck();
      options.beforeSpawn();
      return child;
    });
    admitWatched();
    let claimedBeforeCheck: string[] | undefined;
    spawnAfter(() => { claimedBeforeCheck = claimed(); });
    const result = await spawnMxcConfinedChild(spec());
    // Nothing is registered until the final check, and the claim lasts until the holder's release.
    expect(claimedBeforeCheck).toEqual([]);
    expect(claimed()).toEqual(children);
    await result.release();
    expect(claimed()).toEqual([]);
    admitWatched();
    spawnAfter(() => { state.missing.delete("D:\\work\\.ave"); });
    await expect(spawnMxcConfinedChild(spec())).rejects.toThrow(t("sandboxPolicy.windowsProtectedWriteRefused", { path: children[0] }));
    expect(claimed()).toEqual([]);
    // A start that fails after the claim releases it.
    admitWatched();
    state.spawn.mockImplementationOnce(async (_request, options) => {
      options.beforeSpawn();
      throw new Error("[fixture] native creation failed");
    });
    await expect(spawnMxcConfinedChild(spec())).rejects.toThrow("[fixture] native creation failed");
    expect(claimed()).toEqual([]);
  });

  it.runIf(process.platform === "win32").each(["absent", "present"] as const)("leaves no watched claim on a pre-authorization failure with protected names %s", async (presence) => {
    const carrier = "D:\\work\\.ave";
    const children = ["commands", "hooks"].map(name => win32.join(carrier, name));
    state.missing.add(carrier);
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({ allowRead: ["C:\\runtime", "C:\\Windows"],
      allowWrite: ["D:\\work"], denyRead: [], denyWrite: children, requiredWriteDenies: children, protectedFloor: [] }), assertStillValid: state.validate });
    const makeQuarantine = vi.spyOn(quarantine, "createSandboxQuarantine").mockRejectedValue(new Error("fixture quarantine"));
    const measure = vi.fn(() => {
      if (presence === "present") state.missing.delete(carrier);
      return watchedProtectedRows();
    });
    let duringAuthorization: readonly string[] | undefined;
    state.spawn.mockImplementationOnce(async (request, options) => {
      const child = { id: 47, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        completion: new Promise(() => {}), startEvidence: started(request), dispose: vi.fn().mockResolvedValue(undefined) };
      options.onOwned(child);
      state.executableStamp = 2n;
      state.onExecutableStat = () => {
        state.onExecutableStat = undefined;
        duringAuthorization = measure();
      };
      options.beforeSpawn();
      return child;
    });
    try {
      await expect(spawnMxcConfinedChild(spec())).rejects.toThrow(/does not match/);
      expect(measure).toHaveBeenCalledOnce();
      expect({ duringAuthorization, afterRelease: watchedProtectedRows(), pending: hasWatchedWork(), quarantineCalls: makeQuarantine.mock.calls.length })
        .toEqual({ duringAuthorization: [], afterRelease: [], pending: false, quarantineCalls: 0 });
    } finally {
      state.missing.add(carrier);
      watchedRows.pruneWatchedRows([]);
      await sweepWatchedRows({ commandId: "fixture-cleanup" });
      makeQuarantine.mockRestore();
    }
  });

  it.runIf(process.platform === "win32").each(["receipt", "failure"] as const)("hands a holder's quarantine %s to the next sandboxed command result", async (kind) => {
    const children = ["D:\\work\\.ave\\commands", "D:\\work\\.ave\\hooks"];
    state.missing.add("D:\\work\\.ave");
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({ allowRead: ["C:\\runtime", "C:\\Windows"],
      allowWrite: ["D:\\work"], denyRead: [], denyWrite: children, requiredWriteDenies: children, protectedFloor: [] }), assertStillValid: state.validate });
    // A holder has no command result of its own to carry what its release moved or could not move.
    const claim = vi.spyOn(watchedRows, "claimMxcWatchedRows").mockReturnValue({ start: (assertStillValid) => assertStillValid?.(), release: async () => {
      if (kind === "failure") throw new WatchedQuarantineError("[fixture] holder quarantine failed");
      return "[fixture] holder quarantine receipt";
    } });
    try {
      const result = await spawnMxcConfinedChild(spec());
      await result.release();
    } finally {
      claim.mockRestore();
    }
    await expect(sweepWatchedRows({ commandId: "next-command" })).resolves.toBe(`[fixture] holder quarantine ${kind === "failure" ? "failed" : "receipt"}`);
  });

  it("bounds hook startup cancellation while the registry still owns native cleanup", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const stopping = deferred<void>();
    const nativeStop = deferred<void>();
    const releaseStaging = vi.fn(async () => {});
    const dispose = vi.fn(() => { stopping.resolve(); return nativeStop.promise; });
    const stdin = new PassThrough();
    const write = vi.spyOn(stdin, "write");
    let nativeStarted = false;
    const freshSpec = () => ({ ...spec(), replacementScope: "hook:startup", releaseStaging });
    state.spawn.mockImplementationOnce(async (request, options) => {
      options.beforeSpawn();
      const child = { id: 47, stdin, stdout: new PassThrough(), stderr: new PassThrough(),
        completion: new Promise(() => {}), startEvidence: started(request), dispose };
      options.onOwned(child);
      nativeStarted = true;
      return child;
    });
    const startup = spawnMxcConfinedChild({
      ...freshSpec(), signal: controller.signal,
      assertStillValid: () => { if (nativeStarted) controller.abort(); },
    });
    let settled = false;
    const denial = startup.then((holder) => holder.process.stdin.write("hook input"), (error: unknown) => error)
      .finally(() => { settled = true; });
    try {
      await stopping.promise;
      const budget = TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs;
      await vi.advanceTimersByTimeAsync(budget - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      const refusal = await denial;
      expect(refusal).toMatchObject({
        message: "Extension holder cleanup remains owned by shutdown",
        cause: { errors: [expect.objectContaining({ message: "Extension start was cancelled" }),
          expect.objectContaining({ message: "Extension startup cleanup deadline exceeded" })] },
      });
      expect(write).not.toHaveBeenCalled();
      expect(dispose).toHaveBeenCalledOnce();
      expect(releaseStaging).not.toHaveBeenCalled();
      await expect(spawnMxcConfinedChild(freshSpec())).rejects.toThrow("scope is still owned");
      expect(state.spawn).toHaveBeenCalledOnce();
      nativeStop.resolve();
      await drainMxcHolderLifetimes();
      expect(releaseStaging).toHaveBeenCalledOnce();
      const replacement = await spawnMxcConfinedChild(freshSpec());
      await replacement.release();
    } finally {
      nativeStop.resolve();
      await denial;
    }
  });

  it.runIf(process.platform === "win32")("blocks a fresh hook incarnation until native stop, watched sweep and staging settle", async () => {
    const children = ["D:\\work\\.ave\\commands", "D:\\work\\.ave\\hooks"];
    state.missing.add("D:\\work\\.ave");
    state.admit.mockReturnValueOnce({ model: mxcPolicyModel({ allowRead: ["C:\\runtime", "C:\\Windows"],
      allowWrite: ["D:\\work"], denyRead: [], denyWrite: children, requiredWriteDenies: children, protectedFloor: [] }), assertStillValid: state.validate });
    const stop = deferred<void>();
    const sweep = deferred<void>();
    const staging = deferred<void>();
    const releaseWatch = vi.fn(async () => { await sweep.promise; return undefined; });
    const releaseStaging = vi.fn(() => staging.promise);
    const claim = vi.spyOn(watchedRows, "claimMxcWatchedRows").mockReturnValue({
      start: (assertStillValid) => assertStillValid?.(), release: releaseWatch,
    });
    const freshSpec = () => ({ ...spec(), replacementScope: "hook:fixture", releaseStaging });
    const first = await spawnMxcConfinedChild(freshSpec());
    vi.mocked(first.process.dispose).mockReturnValue(stop.promise);
    const cleanup = first.release();
    try {
      expect(first.release()).toBe(cleanup);
      await expect(spawnMxcConfinedChild(freshSpec())).rejects.toThrow("scope is still owned");
      expect(releaseWatch).not.toHaveBeenCalled();
      stop.resolve();
      await vi.waitFor(() => expect(releaseWatch).toHaveBeenCalledOnce());
      await expect(spawnMxcConfinedChild(freshSpec())).rejects.toThrow("scope is still owned");
      expect(releaseStaging).not.toHaveBeenCalled();
      sweep.resolve();
      await vi.waitFor(() => expect(releaseStaging).toHaveBeenCalledOnce());
      await expect(spawnMxcConfinedChild(freshSpec())).rejects.toThrow("scope is still owned");
      expect(state.spawn).toHaveBeenCalledOnce();
      staging.resolve();
      await cleanup;
      const replacement = await spawnMxcConfinedChild(freshSpec());
      await replacement.release();
      expect(state.spawn).toHaveBeenCalledTimes(2);
      expect(first.process.dispose).toHaveBeenCalledOnce();
    } finally {
      stop.resolve(); sweep.resolve(); staging.resolve();
      await cleanup;
      claim.mockRestore();
    }
  });

  it("binds ranked write grants, HOME and temp to the captured write roots and the staging layout", async () => {
    admitWrites("D:\\work", "D:\\stray");
    await expect(spawnMxcConfinedChild(spec())).rejects.toThrow(/outside this holder's captured write roots/);
    await expect(spawnMxcConfinedChild({ ...spec(), home: "D:\\elsewhere\\home" })).rejects.toThrow(/captured write roots/);
    await expect(spawnMxcConfinedChild({ ...spec(), home: "C:\\ave\\sandbox\\home\\holder-a",
      filesystemOwnership: { readRoots: [], writeRoots: ["D:\\work", "C:\\ave\\sandbox\\home\\holder-a"], hostStorageRoots: [] } }))
      .rejects.toThrow(/dedicated staging tree/);
    expect(state.lease).not.toHaveBeenCalled();
  });

  it("canonicalizes a not-yet-created path through its longest existing ancestor", async () => {
    admitWrites("D:\\work", "D:\\parent-stage");
    const parent = await spawnMxcConfinedChild({ ...spec(), home: "D:\\parent-stage\\home", temp: "D:\\parent-stage\\temp",
      allowWrite: ["D:\\work", "D:\\parent-stage"],
      filesystemOwnership: { readRoots: [], writeRoots: ["D:\\work", "D:\\parent-stage"], hostStorageRoots: [] } });
    // D:\\alias is a junction to the parent's writable D:\\work; the child's HOME below it does not exist yet, so only
    // canonicalizing its existing ancestor reveals that it would be created inside the parent's root.
    state.junctions.set("D:\\alias", "D:\\work");
    state.missing.add("D:\\alias\\child-home");
    admitWrites("D:\\child");
    await expect(spawnMxcConfinedChild({ ...siblingChild(parent), home: "D:\\alias\\child-home",
      filesystemOwnership: { readRoots: [], writeRoots: ["D:\\child", "D:\\alias\\child-home"], hostStorageRoots: [] } }))
      .rejects.toThrow(/HOME or temp lies at or inside another live holder's writable root/);
    await parent.release();
  });

  it("refuses in the reverse direction too, so the outcome does not depend on admission order", async () => {
    const parent = await spawnMxcConfinedChild(spec());
    admitWrites("D:\\outer\\inner");
    const inner = await spawnMxcConfinedChild(siblingChild(parent, "D:\\outer\\inner"));
    // A new holder whose writable root contains a live holder's paths is the same race seen from the other side.
    admitWrites("D:\\outer");
    await expect(spawnMxcConfinedChild({ ...siblingChild(inner, "D:\\outer"), parent: undefined }))
      .rejects.toThrow(/another live holder's writable root|HOME or temp/);
    await drainMxcHolderLifetimes();
  });

  it("never lets HOME or temp share an equal root with another live holder", async () => {
    const parent = await spawnMxcConfinedChild(spec());
    // Equal writable roots are otherwise allowed; HOME exactly at the parent's writable root is not.
    admitWrites("D:\\work", "D:\\child");
    await expect(spawnMxcConfinedChild({ ...siblingChild(parent), home: "D:\\work", allowWrite: ["D:\\work", "D:\\child"],
      filesystemOwnership: { readRoots: [], writeRoots: ["D:\\work", "D:\\child"], hostStorageRoots: [] } }))
      .rejects.toThrow(/HOME or temp lies at or inside another live holder's writable root/);
    await parent.release();
  });
});

it.each([
  { scenario: "waits for a delegated worker before retiring its plugin generation", quit: false },
  { scenario: "hands an active Disable retry to the holder drain and Quit backstop", quit: true },
])("delegated worker retirement ($scenario)", async ({ quit }) => {
  const { makeTestPluginRuntime, makeTestTreeWritable, writeTestPlugin, writeTestPluginRegistry, untrackTestPluginRuntime } = await import("../../plugins/__tests__/test-helpers.js");
  const { buildInstallReceipt, writeInstallReceipt } = await import("../../plugins/plugin-install-receipt.js");
  const { PluginBundleLifecycle } = await import("../../plugins/plugin-bundle-lifecycle.js");
  const { ScriptHookManager } = await import("../../hooks/script-hook-manager.js");
  const { SkillStore } = await import("../../main/skill-store.js");
  const { PersonaPromptStore } = await import("../../main/persona-prompt-store.js");
  const { PluginLoopbackManager } = await import("../../mcp/plugin-loopback-manager.js");
  const { consumePluginChildInput } = await import("../../__tests__/support/plugin-child-input.js");
  const { servePluginChild } = await import("../../plugins/isolation/plugin-child-main.js");
  const { spawnWorker, withWorkerCommand } = await import("../worker-spawn.js");
  const root = mkdtempSync(join(tmpdir(), "ave-worker-retirement-"));
  state.nativeRoot = root;
  const paths = { rootDir: root, pluginsRoot: join(root, "plugins"), registryPath: join(root, "registry.json") };
  const pluginId = "worker-retirement";
  const entry = "entry.mjs";
  const stopEntered = deferred<void>();
  const stop = vi.fn(async () => {});
  const hooks = globalThis as { __workerRetirementStop?: typeof stop };
  hooks.__workerRetirementStop = stop;
  const { manifest, manifestPath, pluginDir } = await writeTestPlugin(paths, {
    id: pluginId, entry,
    entrySource: `export default async ({ hostApi }) => {
      await hostApi.spawnWorker({ workerId: "indexer", command: "runtime.exe", control: "output-only-v1" });
      return { handlers: {}, stop: () => globalThis.__workerRetirementStop() };
    };`,
  });
  await writeTestPluginRegistry(paths, [{ id: pluginId, manifestPath, enabled: true }]);
  const { receipt } = await buildInstallReceipt(pluginDir, {
    pluginId, version: manifest.version, installSource: "marketplace", artifactSha256: "a".repeat(64),
    signerKeyId: "fixture", files: [entry, "plugin.json"],
  });
  await writeInstallReceipt(root, receipt);
  const writerReleased = deferred<void>();
  const workerDeadline = new MxcProcessCleanupError("Extension supervisor cleanup deadline exceeded");
  const workerCleanup = vi.fn(() => quit
    ? new Promise<void>((_, reject) => setTimeout(() => reject(workerDeadline), TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs))
    : writerReleased.promise);
  const retryWorkerCleanup = vi.fn(() => writerReleased.promise);
  const makeNative = (dispose: () => Promise<void>, pluginChild: boolean, retryDisposal = dispose) => {
    state.spawn.mockImplementationOnce(async (request, options) => {
      const stdin = new PassThrough(), stdout = new PassThrough();
      const completion = deferred<{ exitCode: number; timedOut: boolean }>();
      const service = pluginChild ? servePluginChild(consumePluginChildInput(stdin, stdout), stdout) : undefined;
      const child = { id: 42, stdin, stdout, stderr: new PassThrough(), completion: completion.promise, startEvidence: started(request),
        dispose: async () => { service?.hostGone(); await dispose(); completion.resolve({ exitCode: 0, timedOut: false }); },
        retryDisposal: async () => { await retryDisposal(); completion.resolve({ exitCode: 0, timedOut: false }); } };
      options.onOwned(child);
      options.beforeSpawn();
      return child;
    });
  };
  makeNative(async () => {}, true);
  makeNative(workerCleanup, false, retryWorkerCleanup);
  makeNative(async () => {}, true);
  makeNative(async () => {}, false);

  // Give the real adapters synthetic Windows paths. Native creation and proof use the injected processes above.
  const nativeAdapter = await vi.importActual<typeof import("../../plugins/isolation/mxc-plugin-child.js")>("../../plugins/isolation/mxc-plugin-child.js");
  state.spawnPluginChild.mockImplementation((launch, intent, onTerminating, admission) =>
    nativeAdapter.spawnMxcPluginChild(launch, { ...intent, command: spec().command, cwd: spec().cwd, args: [], baseEnv: spec().baseEnv,
      envelope: { read: ["D:\\work"], write: ["D:\\work"] } }, onTerminating, admission));
  state.admit.mockImplementation(request => ({
    model: mxcPolicyModel({ allowRead: request.allowRead, allowWrite: request.allowWrite, denyRead: [], denyWrite: [], protectedFloor: [] }),
    assertStillValid: state.validate,
  }));
  state.spawnBundledHolder.mockImplementation(async (input: Parameters<typeof spawnMxcBundledHolder>[0]) => {
    if (!input.parent || !input.workerTransport) throw new Error("Missing worker admission from delegation");
    const worker = await spawnMxcConfinedChild({
      ...spec(), cwd: "D:\\worker", home: "D:\\worker\\home", temp: "D:\\worker\\temp",
      allowWrite: ["D:\\worker"], filesystemOwnership: { readRoots: [], writeRoots: ["D:\\worker"], hostStorageRoots: [] },
      egressOwner: input.egressOwner, parent: input.parent, workerTransport: input.workerTransport,
      ...(input.onLifetimeRegistered ? { onLifetimeRegistered: input.onLifetimeRegistered } : {}),
    });
    return { ...worker, quarantined: false };
  });
  const launchReleased = vi.fn();
  const factory = createOutOfProcessPluginFactory({
    manifest, launch: { kind: "entry", entryPath: join(pluginDir, entry) }, prepareMxcChild: async () => {
      const launch = nativePluginLaunch({ release: launchReleased });
      return { ...launch, filesystemOwnership: { ...launch.filesystemOwnership, writeRoots: [...launch.filesystemOwnership.writeRoots, "D:\\work"] } };
    },
    registerSandboxEnvelope: () => ({ assertCurrent() {}, dispose() {}, quarantine() {}, terminating() {} }),
  });
  let delegateFailure: unknown;
  const delegated = vi.fn((worker: Parameters<NonNullable<ReturnType<typeof createNoopHostApiForTests>["spawnWorker"]>>[0]) =>
    withWorkerCommand(pluginId, manifest, worker, resolved => spawnWorker({ ...resolved, pluginId })).catch((error: unknown) => { delegateFailure = error; throw error; }));
  const runtime = makeTestPluginRuntime(paths, { installReceiptCacheRoot: root });
  const lifecycle = new PluginBundleLifecycle({
    pluginRuntime: runtime,
    receiptCacheRoot: root,
    skillStore: new SkillStore({ userDir: join(root, "skills") }),
    personaPromptStore: new PersonaPromptStore({ userDir: join(root, "prompts") }),
    hookManager: new ScriptHookManager(),
    loopbackManager: new PluginLoopbackManager(runtime, new ToolRegistry(), vi.fn()),
    mcpManager: {
      bundledServerIdsForPlugin: () => [],
      prepareBundledGeneration: async () => ({ published: false }),
      publishBundledGeneration: (prepared: { published: boolean }) => { prepared.published = true; },
      retirePublishedMcpReplacement: async () => {},
      discardBundledGeneration: async () => {},
      disconnectBundledGeneration: async () => {},
    } as never,
    revokeOperationGeneration: vi.fn(),
    skillOverlay: { clearPluginGeneration: vi.fn() },
    onContributionsUpdated: vi.fn(),
  });
  runtime.setGenerationAccess(lifecycle);
  const loader = vi.spyOn(runtime as unknown as {
    importPluginFactoryForLifecycle(): Promise<{ arm: string; createPlugin: typeof factory }>;
  }, "importPluginFactoryForLifecycle").mockResolvedValue({
    arm: "child", createPlugin: context => factory({ ...context, hostApi: { ...context.hostApi, spawnWorker: delegated } }),
  });
  let quitting: Promise<unknown> | undefined;
  try {
    await runtime.startAll();
    if (delegateFailure) throw delegateFailure;
    const incumbent = lifecycle.getActive(pluginId)?.generationId;
    expect(incumbent).toBeDefined();
    expect(delegated).toHaveBeenCalledOnce();
    expect(state.spawn).toHaveBeenCalledTimes(2);
    stop.mockImplementationOnce(() => {
      stopEntered.resolve();
      return new Promise<void>(() => {});
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const disabling = runtime.setPluginEnabled(pluginId, false);
    void disabling.catch(() => {});
    await Promise.race([stopEntered.promise, disabling.then(() => { throw new Error("Disable settled before the stop hook"); })]);
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.pluginStartupDefaultMs);
    expect(workerCleanup).toHaveBeenCalledOnce();
    expect(launchReleased).not.toHaveBeenCalled();
    expect(runtime.listPluginCards().find(card => card.id === pluginId)?.stopping).toBe(true);
    expect(state.spawn).toHaveBeenCalledTimes(2);
    if (quit) {
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs + 100);
      expect(retryWorkerCleanup).toHaveBeenCalledOnce();
      expect(workerCleanup).toHaveBeenCalledOnce();
      const { runAppShutdownCleanup } = await import("../../main/app-shutdown.js");
      const { setServices } = await import("../../main/app-state.js");
      const { forceKillManagedChildProcesses } = await import("../../main/managed-child-processes.js");
      const lifetimes = await import("../mxc-holder-lifetime.js");
      const drain = vi.spyOn(lifetimes, "drainMxcHolderLifetimes");
      const stopAllStarted = deferred<void>();
      const stopAll = runtime.stopAll.bind(runtime);
      const stopRuntime = vi.spyOn(runtime, "stopAll").mockImplementation(options => {
        stopAllStarted.resolve();
        return stopAll(options);
      });
      setServices({ pluginRuntime: runtime, settingsService: { get: () => undefined } } as never);
      try {
        let outcome: unknown;
        quitting = runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false }).then(result => { outcome = result; });
        await Promise.race([stopAllStarted.promise, quitting.then(() => { throw new Error("Quit settled before stopping the runtime"); })]);
        await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.pluginRetirementDrainMs);
        expect(outcome).toBe("failed");
        await expect(stopRuntime.mock.results[0]?.value).resolves.toEqual({ unfinished: expect.any(Array) });
        await expect(drain.mock.results[0]?.value).rejects.toThrow("Container holder cleanup is unverified");
        expect(forceKillManagedChildProcesses).toHaveBeenCalledWith("before-quit cleanup failed");
        expect(drain).toHaveBeenCalledBefore(vi.mocked(forceKillManagedChildProcesses));
        expect(workerCleanup).toHaveBeenCalledOnce();
        expect(stop).toHaveBeenCalledOnce();
        expect(launchReleased).not.toHaveBeenCalled();
        writerReleased.resolve();
        await vi.advanceTimersByTimeAsync(300);
        await expect(disabling).rejects.toThrow();
        expect(launchReleased).toHaveBeenCalledOnce();
        expect(runtime.listPluginCards().find(card => card.id === pluginId)?.installFailureMessage).toMatch(/cleanup is unconfirmed/);
        expect(lifecycle.getActive(pluginId)).toBeUndefined();
        expect(state.spawn).toHaveBeenCalledTimes(2);
      } finally {
        setServices(null);
        stopRuntime.mockRestore();
        drain.mockRestore();
      }
      return;
    }
    writerReleased.resolve();
    await vi.advanceTimersByTimeAsync(300);
    await expect(disabling).resolves.toBeUndefined();
    expect(launchReleased).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    vi.useRealTimers();
    await runtime.setPluginEnabled(pluginId, true);
    expect(delegated).toHaveBeenCalledTimes(2);
    expect(state.spawn).toHaveBeenCalledTimes(4);
    expect(lifecycle.getActive(pluginId)?.generationId).not.toBe(incumbent);
  } finally {
    writerReleased.resolve();
    if (quitting) {
      await vi.advanceTimersByTimeAsync(300);
      await quitting;
    }
    vi.useRealTimers();
    await drainMxcHolderLifetimes();
    await runtime.stopAll();
    untrackTestPluginRuntime(runtime);
    loader.mockRestore();
    state.spawnPluginChild.mockReset();
    state.spawnBundledHolder.mockReset();
    delete hooks.__workerRetirementStop;
    await makeTestTreeWritable(root);
    await cleanupTmpDir(root);
  }
});
