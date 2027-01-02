// A hosted drive maps Windows paths to files in the node project's temporary directory.
const driveFixture = vi.hoisted(() => ({
  enabled: false, backing: "", stagingParent: "",
  parent: undefined as MxcConfinedChildSpawn | undefined,
  shellPlan: undefined as HostShellExecutionPlan | undefined,
  toHost: (path: string): string => path,
  toNative: (path: string): string => path,
}));

const resolveDependency = vi.hoisted(() => vi.fn());
vi.mock("../../plugins/dependencies/host.js", () => ({ pluginDependencyStore: () => ({ resolveExecutable: resolveDependency }) }));

vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: () => { throw new Error("The admission fixture must never launch a process"); },
}));

vi.mock("node:path", async original => {
  const actual = await original<typeof import("node:path")>();
  const paths = Object.fromEntries(Object.entries(actual).map(([key, value]) => [key, typeof value === "function"
    ? (...args: unknown[]) => Reflect.apply(driveFixture.enabled ? actual.win32[key as keyof typeof actual.win32] as (...args: unknown[]) => unknown : value, undefined, args)
    : value]));
  Object.defineProperty(paths, "sep", { get: () => driveFixture.enabled ? "\\" : actual.sep });
  Object.defineProperty(paths, "default", { value: paths });
  return paths;
});

vi.mock("node:fs", async original => {
  const actual = await original<typeof import("node:fs")>();
  const paths = await vi.importActual<typeof import("node:path")>("node:path");
  const existingCase = (path: string): string => {
    if (path !== driveFixture.backing && !path.startsWith(driveFixture.backing + paths.sep)) return path;
    let parent = driveFixture.backing;
    for (const component of paths.relative(driveFixture.backing, path).split(paths.sep).filter(Boolean)) {
      let names: string[];
      try { names = actual.readdirSync(parent); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; names = []; }
      const stored = names.find(name => name === component) ?? names.find(name => name.toLowerCase() === component.toLowerCase());
      parent = paths.join(parent, stored ?? component);
    }
    return parent;
  };
  const toHost = (path: unknown): unknown => {
    if (!driveFixture.enabled || typeof path !== "string") return path;
    if (/^[Dd]:[\\/]/u.test(path)) return existingCase(paths.join(driveFixture.backing, ...path.slice(3).split(/[\\/]/u)));
    if (/^[A-Za-z]:[\\/]/u.test(path)) {
      const drive = path[0];
      if (drive === undefined) throw new Error("Native fixture drive is missing");
      return existingCase(paths.join(driveFixture.backing, "other-drives", drive.toUpperCase(), ...path.slice(3).split(/[\\/]/u)));
    }
    if (/^[\\/]/u.test(path)) return existingCase(paths.join(driveFixture.backing, ...path.slice(1).split(/[\\/]/u)));
    return path;
  };
  const toNative = (path: string): string => {
    const otherDrive = paths.join(driveFixture.backing, "other-drives") + paths.sep;
    if (path.startsWith(otherDrive)) return paths.win32.join(`${path[otherDrive.length]}:\\`, path.slice(otherDrive.length + 2));
    return path.startsWith(driveFixture.backing) ? paths.win32.join("D:\\", paths.relative(driveFixture.backing, path)) : path;
  };
  driveFixture.toHost = path => toHost(path) as string;
  driveFixture.toNative = toNative;
  const wrap = (fn: (...args: unknown[]) => unknown) => (...args: unknown[]) => Reflect.apply(fn, undefined, [toHost(args[0]), ...args.slice(1)]);
  const realpath = (fn: (...args: unknown[]) => string) => (...args: unknown[]) => {
    const value = Reflect.apply(fn, undefined, [toHost(args[0]), ...args.slice(1)]);
    return driveFixture.enabled ? toNative(value) : value;
  };
  const realpathSync = Object.assign(realpath(actual.realpathSync as (...args: unknown[]) => string), {
    native: realpath(actual.realpathSync.native as (...args: unknown[]) => string),
  });
  const methods = ["accessSync", "lstatSync", "statSync", "openSync", "opendirSync", "readFileSync", "readdirSync", "mkdirSync", "writeFileSync", "unlinkSync", "chmodSync", "rmdirSync", "rmSync", "existsSync"] as const;
  return { ...actual, ...Object.fromEntries(methods.map(key => [key, wrap(actual[key] as (...args: unknown[]) => unknown)])), realpathSync,
    readlinkSync: wrap(actual.readlinkSync as (...args: unknown[]) => unknown),
  };
});

vi.mock("../windows-stamp-targets.js", async original => {
  const actual = await original<typeof import("../windows-stamp-targets.js")>();
  // The drive fixture answers every pin through its native drive, so the shipped pinner admits each grant as Windows does.
  return (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedStampTargets(actual, () => driveFixture.enabled);
});
// Keep the isolation guard on the backing paths that this fixture can actually open.
vi.mock("../../shared/ave-home-test-guard.js", async original => {
  const actual = await original<typeof import("../../shared/ave-home-test-guard.js")>();
  return { ...actual, checkSandboxStampTargets: (paths: readonly string[]) => actual.checkSandboxStampTargets(
    driveFixture.enabled ? paths.map(path => (/^[A-Za-z]:[\\/]/u.test(path) ? driveFixture.toHost(path) : path)) : paths) };
});
// Supply hosted path facts on Windows as well as on other kernels.
vi.mock("../mxc-runtime-root.js", async original =>
  (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedRuntimeRoot(await original(), "linux"));
vi.mock("../../shared/windows-configuration-handles.js", async original =>
  (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original(), "linux"));
vi.mock("../../shared/windows-path-facts.js", async original => {
  const facts = await (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original(), "linux");
  return { ...facts, pinWindowsPaths: (paths: readonly string[]) => {
    if (!driveFixture.enabled || process.platform !== "win32") return facts.pinWindowsPaths(paths);
    const native = <T extends { canonical: string | null }>(row: T): T =>
      ({ ...row, canonical: row.canonical === null ? null : driveFixture.toNative(row.canonical) });
    // A native row lists its ancestors from its own volume root, never the host directories above the backing drive.
    return facts.pinWindowsPaths(paths.map(driveFixture.toHost)).map((row, index) => {
      const depth = (paths[index] ?? "").slice(3).split(/[\\/]+/u).filter(Boolean).length;
      return { ...native(row), ancestors: depth === 0 ? [] : row.ancestors.slice(-depth).map(native) };
    });
  } };
});

vi.mock("../../shared/policy-home.js", async original => {
  const actual = await original<typeof import("../../shared/policy-home.js")>();
  const os = await import("node:os");
  return { ...actual, policyHomeAnchors: () => [os.homedir()] };
});

vi.mock("node:os", async original => ({ ...(await original<typeof import("node:os")>()) }));

vi.mock("../sandbox-path-spelling.js", async original => {
  const actual = await original<typeof import("../sandbox-path-spelling.js")>();
  const paths = await vi.importActual<typeof import("node:path")>("node:path");
  return { ...actual, normalizePathForSandbox: (path: string, ...args: unknown[]) => driveFixture.enabled && /^[A-Za-z]:[\\/]/u.test(path)
    ? paths.win32.normalize(path) : Reflect.apply(actual.normalizePathForSandbox, undefined, [path, ...args]) };
});

vi.mock("../windows-extension-start-integrity.js", async original => ({
  ...await original<typeof import("../windows-extension-start-integrity.js")>(),
  requireExtensionStagingParent: () => driveFixture.stagingParent,
}));

vi.mock("../sandbox-capability.js", async original => {
  const actual = await original<typeof import("../sandbox-capability.js")>();
  const ready = { selectedBackend: "mxc", readiness: "ready" };
  return {
    ...actual,
    getExtensionBackendPlan: () => ready,
    getWindowsHolderBackendPlan: () => ready,
    getHostShellExecutionPlan: () => driveFixture.shellPlan,
    isSandboxGateUndecidedAtBoot: () => false,
  };
});

vi.mock("../../main/memory-map/local-runtime-win32.js", async original => ({
  ...await original<typeof import("../../main/memory-map/local-runtime-win32.js")>(),
  refreshLocalInferenceAdmission: async () => undefined,
  assertLocalEmbeddingRuntime: () => "mxc",
}));

vi.mock("../mxc-holder-lifetime.js", async original => ({
  ...await original<typeof import("../mxc-holder-lifetime.js")>(),
  liveMxcPluginChildHolder: () => driveFixture.parent,
}));

vi.mock("../../main/default-workspace-root.js", () => ({ getDefaultWorkspaceRoot: () => WORKSPACE }));

vi.mock("../confined-child.js", async original => {
  const actual = await original<typeof import("../confined-child.js")>();
  return {
    ...actual,
    assertMxcDescendantOutsideParent: () => undefined,
    spawnMxcConfinedChild: (spec: MxcConfinedChildSpec) => admitAtLaunchBoundary(spec),
  };
});

import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { join, resolve, win32 } from "node:path";
import type * as Ffi from "koffi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitFixtureEnv } from "../../__tests__/support/git-fixture-env.mjs";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { configureHostResources } from "../../main/host-resources.js";
import { setWindowsDriveQueryForTest } from "../../shared/windows-drive-locality.js";
import { isWindowsPathAtOrUnder } from "../../shared/windows-paths/containment.js";
import { localFs, withLocalityDecision } from "../../shared/local-path-io.js";
import type { MxcConfinedChildSpawn, MxcConfinedChildSpec } from "../confined-child.js";
import { admitMxcExtensionFilesystem, getBuiltinShellReadPolicy, getDefaultSensitiveWriteDenyEntries, getDefaultSensitiveWriteDenyPaths, initializeOsSandbox, resetOsSandbox } from "../os-sandbox.js";
import { MXC_FIXTURE_IMAGE_IDENTITY } from "../../__tests__/support/mxc-supervisor.js";
import { createSealedWorkerParentIntent } from "../../__tests__/support/sealed-worker-parent.js";
import { MxcImagePathUnverifiedError } from "../mxc-extension-errors.js";
import { assertMxcExtensionRequest, requireMxcHolderRequest } from "../mxc-extension-request.js";
import { buildMxcConfinedChildRequest } from "../mxc-confined-child-request.js";
import { holdMxcSupervisorImage } from "../mxc-supervisor-image-hold.js";
import { buildMxcShellRequest, powerShellMxcCommandLine, rankMxcFilesystem } from "../mxc-windows.js";
import { observeMxcShellFilesystem } from "../../tools/mxc-shell-launch.js";
import { _powerShellMxcFilesystemForTest } from "../../tools/shell-tools.js";
import { forgetIssuedContainerHome, liveSandboxProcessHomes, recordIssuedContainerHome } from "../sandbox-home-registry.js";
import { mxcRuntimeRootFloorPath } from "../mxc-runtime-root.js";
import { resetWatchedRows } from "../windows-watched-rows.js";
import { spawnMxcBundledHolder } from "../../sandbox/wrap-bundled-command.js";
import { runInferenceChild } from "../../main/memory-map/inference-child-win32.js";
import { derivePluginChildEnvelope } from "../../plugins/isolation/out-of-process-plugin.js";
import { resolvePluginSocketDir } from "../../plugins/plugin-storage-layout.js";
import { prepareMxcPluginChildLaunch } from "../../plugins/isolation/mxc-plugin-child-launch.js";
import { spawnMxcPluginChild } from "../../plugins/isolation/mxc-plugin-child.js";
import { runWithWindowsMxcWorkerParent, spawnWorker } from "../worker-spawn.js";
import { selectManagedPythonWorker } from "../managed-python-worker.js";
import { WindowsDependencyWorker } from "../sealed-dependency-worker.js";
import { currentDependencyPlatform, dependencySealKey } from "../../plugins/dependencies/declaration.js";
import { encodeMxcFrame } from "../mxc-extension-protocol.js";
import { buildHostShellExecutionPlan, type HostShellExecutionPlan } from "../host-shell-execution-plan.js";
import { __issueHostShellExecutionPlanForTest } from "../sandbox-capability.js";
import type { ScriptHookStdin } from "../../hooks/script-hook-types.js";
import { runOneHookScript } from "../../hooks/script-hook-runner.js";
import { McpClient } from "../../mcp/mcp-client.js";
import { buildPolicy, governanceWithPolicy, stdioApproval } from "../../mcp/__tests__/test-helpers.js";
import { ToolRegistry } from "../../tools/registry.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";

const HOST_PLATFORM = process.platform;
const HOST_EXEC_PATH = process.execPath;
const HOST_NO_ASAR = process.noAsar;
const HOST_RESOURCE_PATH = resolve("resources");
const PATTERN_DENY = "*.pem";
const VOLUME = "D:\\";
const INSTALL = win32.join(VOLUME, "Program Files", "Ave");
const RESOURCES = win32.join(INSTALL, "resources");
const IMAGE = win32.join(INSTALL, "Ave.exe");
const BOOTSTRAP = win32.join(RESOURCES, "windows-job", "x64", "ave-job.exe");
const PROFILE = win32.join(VOLUME, "Users", "fixture");
const AVE_HOME = win32.join(PROFILE, ".ave");
const PROGRAM_FILES = win32.dirname(INSTALL);
const WINDOWS = win32.join(VOLUME, "Windows");
const SYSTEM32 = win32.join(WINDOWS, "System32");
const SYSWOW64 = win32.join(WINDOWS, "SysWOW64");
const WORKSPACE = win32.join(VOLUME, "work", "project");
const PLUGIN = win32.join(AVE_HOME, "plugins", "sample", "generation");
const PLUGIN_DATA = win32.join(VOLUME, "plugin-data", "sample", "data");
const PLUGIN_MATCH = win32.join(PLUGIN, "fixture.pem");
const MATCH = win32.join(RESOURCES, "fixture.pem");
const PROXY = "http://127.0.0.1:3210";
const SYSTEM_IMAGE = win32.join(SYSTEM32, "cmd.exe");
const STOP_AT_REQUEST = new Error("Hosted fixture reached the admitted request");

let captured: MxcConfinedChildSpec[];
let outcome: unknown;
let entriesRead: number;
let oversizedRoot: string | undefined;

function admitAtLaunchBoundary(spec: MxcConfinedChildSpec): never {
  captured.push(spec);
  try {
    const grants = withLocalityDecision(() => {
      const approvedDirectoryReads = spec.approvedDirectoryReads ?? [];
      const windows = admitMxcExtensionFilesystem({
        allowRead: [...(spec.allowRead ?? []), BOOTSTRAP], allowWrite: [...(spec.allowWrite ?? [])],
        ...(approvedDirectoryReads.length === 0 ? {} : {
          approvedDirectoryReads: approvedDirectoryReads.map(grant => grant.canonicalPath),
        }),
        denyWrite: [...getDefaultSensitiveWriteDenyEntries(), ...(spec.stagingRoot === undefined ? [] : [win32.join(spec.stagingRoot, ".ave")])],
        floorPierces: spec.floorPierces,
      }, spec.filesystemOwnership, spec.stagingRoot, spec.dependency,
      spec.egressOwner.role === "hook" || spec.egressOwner.role === "mcp-server");
      return rankMxcFilesystem(windows.model, spec.allowProtectedNameLimitation && spec.parent === undefined
        && process.env.AVE_PLUGIN_WORKER_CONFINEMENT !== "1" ? () => {} : undefined);
    });
    const request = buildMxcConfinedChildRequest({
      ...spec, grants, bootstrap: BOOTSTRAP, imageIdentity: MXC_FIXTURE_IMAGE_IDENTITY, proxyUrl: PROXY,
    });
    spec.assertRequest?.(request, spec.cwd);
    if (isWindowsPathAtOrUnder(spec.command, WINDOWS)) {
      const { originalLine } = requireMxcHolderRequest(request);
      const kernel = {
        func: () => { throw new Error("The image gate must refuse before opening the image"); },
      } as unknown as Ffi.LibraryHandle;
      holdMxcSupervisorImage(kernel, originalLine, INSTALL, () => undefined, VOLUME);
    }
    outcome = request;
  } catch (error) {
    outcome = error;
    throw error;
  }
  throw STOP_AT_REQUEST;
}

function writeFixture(path: string) {
  mkdirSync(win32.dirname(path), { recursive: true });
  writeFileSync(path, "");
}

function expectSafeRoots(roots: readonly string[]) {
  const broad = [PROFILE, WINDOWS, SYSTEM32, SYSWOW64, PROGRAM_FILES];
  for (const path of roots) {
    expect(broad.some(root => isWindowsPathAtOrUnder(root, path)), path).toBe(false);
    expect(win32.relative(path, win32.parse(path).root), path).not.toBe("");
  }
}

function budgetMessage(root: string): string {
  return `Windows sandbox policy cannot hold pattern deny: ${PATTERN_DENY} (more than 20000 entries to check under ${root})`;
}

function expectBudgetRefusal(root: string) {
  expect(captured).toHaveLength(1);
  expect(outcome).toBeInstanceOf(Error);
  expect(outcome).toHaveProperty("message", budgetMessage(root));
  expect(entriesRead).toBeGreaterThanOrEqual(20_001);
}

function expectAdmitted(deniedPath = MATCH) {
  expect(captured).toHaveLength(1);
  const [spec] = captured;
  if (spec === undefined) throw new Error("Holder did not reach filesystem admission");
  expectSafeRoots([...(spec.allowRead ?? []), ...spec.filesystemOwnership.readRoots, ...spec.filesystemOwnership.writeRoots]);
  if (outcome instanceof Error) throw outcome;
  assertMxcExtensionRequest(outcome);
  const request = outcome;
  expectSafeRoots([...request.filesystem.readonlyPaths, ...request.filesystem.readwritePaths]);
  expect(request.filesystem.readonlyPaths).toContain(BOOTSTRAP);
  expect(request.filesystem.deniedPaths).toContain(deniedPath);
  expect(request.environment).toMatchObject({ HOME: spec.home, TMPDIR: spec.temp });
  expect(entriesRead).toBeGreaterThan(0);
  expect(entriesRead).toBeLessThan(1_000);
}

beforeEach(async () => {
  process.noAsar = true;
  captured = [];
  outcome = undefined;
  entriesRead = 0;
  oversizedRoot = undefined;
  driveFixture.backing = realpathSync(mkdtempSync(join(os.tmpdir(), "mxc-holder-admission-")));
  driveFixture.enabled = true;
  setProcessPlatform("win32");
  setWindowsDriveQueryForTest(drive => /^(?:C|D):$/iu.test(drive) ? String.raw`\Device\HarddiskVolume1` : null);
  configureHostResources({ resourcePath: RESOURCES, isPackaged: false });
  Object.defineProperty(process, "execPath", { value: IMAGE, configurable: true });
  vi.spyOn(os, "homedir").mockReturnValue(PROFILE);
  for (const [name, value] of Object.entries(gitFixtureEnv(PROFILE, {}))) vi.stubEnv(name, value);
  vi.stubEnv("USERPROFILE", PROFILE);
  vi.stubEnv("AVE_HOME", AVE_HOME);
  vi.stubEnv("LOCALAPPDATA", win32.join(PROFILE, "AppData", "Local"));
  vi.stubEnv("ProgramData", win32.join(VOLUME, "ProgramData"));
  vi.stubEnv("ProgramFiles", PROGRAM_FILES);
  vi.stubEnv("SystemRoot", WINDOWS);
  vi.stubEnv("PATH", INSTALL);
  vi.stubEnv("AVE_TEST_SANDBOX_BASE", win32.join(PROFILE, "sandbox-cache"));
  vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", undefined);
  driveFixture.stagingParent = win32.join(mxcRuntimeRootFloorPath(), "staging");
  for (const directory of [driveFixture.stagingParent, WORKSPACE, PLUGIN, PLUGIN_DATA, AVE_HOME]) mkdirSync(directory, { recursive: true });
  for (const path of [IMAGE, BOOTSTRAP, win32.join(RESOURCES, "app.asar"), MATCH, PLUGIN_MATCH, SYSTEM_IMAGE,
    win32.join(INSTALL, "runtime.dll"), win32.join(SYSTEM32, "kernel.dll"), win32.join(WORKSPACE, "notes.txt")]) writeFixture(path);
  for (let index = 0; index < 40; index += 1) writeFixture(win32.join(INSTALL, "locales", `locale-${index}.pak`));
  for (let index = 0; index < 384; index += 1) writeFixture(win32.join(RESOURCES, "app.asar.unpacked", `module-${index}.js`));

  await initializeOsSandbox({ denyRead: [PATTERN_DENY], windows: { externalConfinement: true } });
  const open = localFs.opendir;
  vi.spyOn(localFs, "opendir").mockImplementation(verdict => {
    const opened = open(verdict);
    const read = opened.readSync.bind(opened);
    const sample = verdict.path === oversizedRoot ? read() : null;
    let index = 0;
    vi.spyOn(opened, "readSync").mockImplementation(() => {
      const entry = sample === null ? read() : index < 20_001
        ? Object.assign(Object.create(sample), { name: `fixture-${index++}.txt` }) as typeof sample : null;
      if (entry !== null) entriesRead += 1;
      return entry;
    });
    return opened;
  });
});

afterEach(async () => {
  try {
    await resetOsSandbox();
    resetWatchedRows();
  } finally {
    driveFixture.enabled = false;
    driveFixture.parent = undefined;
    driveFixture.shellPlan = undefined;
    setWindowsDriveQueryForTest();
    setProcessPlatform(HOST_PLATFORM);
    process.noAsar = HOST_NO_ASAR;
    Object.defineProperty(process, "execPath", { value: HOST_EXEC_PATH, configurable: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    configureHostResources({ resourcePath: HOST_RESOURCE_PATH, isPackaged: false });
    if (driveFixture.backing) rmSync(driveFixture.backing, { recursive: true, force: true });
  }
});

const BASE_ENV = { ELECTRON_RUN_AS_NODE: "1", SystemRoot: WINDOWS };
const HOOK_PAYLOAD: ScriptHookStdin = {
  hookType: "pre", toolName: "fs_write", source: "builtin", category: "write", input: {},
  sessionId: "fixture", trustOrigin: "user-keyboard",
};

describe("Windows extension holder request admission", () => {
  it("admits the bundled holder through the confined child request builder", async () => {
    await expect(spawnMxcBundledHolder({
      label: "fixture", command: IMAGE, args: [], baseEnv: BASE_ENV, holderEnv: {},
      allowRead: [RESOURCES], allowWrite: [], ownedReadRoots: [RESOURCES],
      egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "fixture" },
    })).rejects.toBe(STOP_AT_REQUEST);
    expectAdmitted();
  });

  it.each([SYSTEM32, SYSWOW64])("refuses the original image under %s at the packaged image gate", async root => {
    const command = win32.join(root, "fixture.exe");
    writeFixture(command);
    await expect(spawnMxcBundledHolder({
      label: "fixture", command, args: [], baseEnv: BASE_ENV, holderEnv: {},
      allowRead: [RESOURCES], allowWrite: [], ownedReadRoots: [RESOURCES],
      egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "fixture" },
    })).rejects.toBeInstanceOf(MxcImagePathUnverifiedError);
    expect(captured[0]?.command).toBe(command);
  });

  it.each([
    [VOLUME, /reaches another holder or host storage/],
    [WINDOWS, /refuses a root or one-component path/],
    [PROGRAM_FILES, /refuses a root or one-component path/],
  ] as const)("refuses the executable directory grant for %s before walking", async (root, refusal) => {
    const command = win32.join(root, "fixture.exe");
    writeFixture(command);
    await expect(spawnMxcBundledHolder({
      label: "fixture", command, args: [], baseEnv: BASE_ENV, holderEnv: {},
      allowRead: [RESOURCES], allowWrite: [], ownedReadRoots: [RESOURCES],
      egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "fixture" },
    })).rejects.toThrow(refusal);
    expect(captured[0]?.allowRead).toContain(root);
    expect(entriesRead).toBe(0);
  });

  it("admits the plugin entry child with production staging and ownership", async () => {
    mkdirSync(resolvePluginSocketDir(PLUGIN_DATA), { recursive: true });
    const intent = {
      pluginId: "sample", command: IMAGE, args: [win32.join(RESOURCES, "app.asar", "plugin-child-main.js")],
      cwd: PLUGIN, pluginDataDir: PLUGIN_DATA, baseEnv: BASE_ENV, floorPierces: [],
      envelope: derivePluginChildEnvelope({ pluginId: "sample", pluginRoot: PLUGIN, pluginDataDir: PLUGIN_DATA, configValue: () => undefined }),
    };
    const launch = await prepareMxcPluginChildLaunch(intent);
    await expect(spawnMxcPluginChild(launch, intent)).rejects.toBe(STOP_AT_REQUEST);
    expectAdmitted();
  });

  it("admits the sealed worker parent with only its generation and runtime read roots", async () => {
    const intent = createSealedWorkerParentIntent("sample", IMAGE, PLUGIN, BASE_ENV);
    const launch = await prepareMxcPluginChildLaunch({ ...intent, pluginDataDir: PLUGIN_DATA });
    await expect(spawnMxcPluginChild(launch, intent)).rejects.toBe(STOP_AT_REQUEST);
    expectAdmitted();
    expect(captured[0]?.allowRead).toEqual([PLUGIN, INSTALL]);
  });

  it.each(["bundled", "managed Python", "System32"] as const)("checks admission for the %s HostApi worker", async variant => {
    const managed = variant === "managed Python";
    const worker = {
      pluginId: "sample", workerId: "fixture", command: variant === "System32" ? SYSTEM_IMAGE : IMAGE, args: [win32.join(PLUGIN, "worker.py")],
      allowReadPaths: [PLUGIN], control: "output-only-v1" as const,
    };
    const pythonRoot = win32.join(AVE_HOME, "runtime", "python-envs", "fixture");
    const binding = {
      image: win32.join(pythonRoot, "python", "python.exe"),
      launcher: win32.join(pythonRoot, "venv", "Scripts", "python.exe"),
      sitePackages: win32.join(pythonRoot, "venv", "Lib", "site-packages"),
      assertCurrent: vi.fn(),
    };
    if (managed) {
      for (const path of [binding.image, binding.launcher, win32.join(binding.sitePackages, "fixture.py")]) writeFixture(path);
    }
    const spec = managed ? { ...selectManagedPythonWorker({ ...worker, command: binding.launcher }, binding), pluginId: worker.pluginId } : worker;
    const parent = { confinement: "windows-mxc" } as MxcConfinedChildSpawn;
    driveFixture.parent = parent;
    const launched = runWithWindowsMxcWorkerParent(parent, () => spawnWorker(spec), managed ? binding : undefined);
    if (variant === "System32") {
      await expect(launched).rejects.toBeInstanceOf(MxcImagePathUnverifiedError);
      return;
    }
    await expect(launched).rejects.toBe(STOP_AT_REQUEST);
    expectAdmitted(variant === "bundled" ? MATCH : PLUGIN_MATCH);
    if (managed) expect(outcome).toMatchObject({
      filesystem: { readonlyPaths: expect.arrayContaining([win32.dirname(binding.image), win32.dirname(win32.dirname(binding.launcher))]) },
    });
  });

  it.each([AVE_HOME, win32.join(PROFILE, ".ave\u0301")])("grants only the selected seal to its delegated worker under %s", async home => {
    vi.stubEnv("AVE_HOME", home);
    const platform = currentDependencyPlatform();
    if (!platform) throw new Error("Expected a worker platform");
    const artifact = { archive: "zip" as const, url: "https://example.org/media.zip", size: 100,
      sha256: "b".repeat(64), executables: { media: "bin/media.exe" } };
    const sealKey = dependencySealKey(artifact);
    const root = win32.join(home, "runtime", "plugin-deps", "sample", "media", sealKey);
    const path = win32.join(root, "bin", "media.exe");
    writeFixture(path);
    writeFixture(win32.join(root, "bin", "codec.dll"));
    resolveDependency.mockResolvedValueOnce({ root, path, record: {
      dependencyId: "media", sealKey, platform, archiveSha256: artifact.sha256, treeDigest: "c".repeat(64), executables: artifact.executables,
    } });
    const dependency = await WindowsDependencyWorker.resolve("sample", {
      id: "media", sourceUrl: artifact.url, license: "MIT", artifacts: { [platform]: artifact },
    }, "media");
    const parent = { confinement: "windows-mxc" } as MxcConfinedChildSpawn;
    driveFixture.parent = parent;
    const spec = { pluginId: "sample", workerId: "media", command: path, allowReadPaths: [PLUGIN], control: "output-only-v1" as const };
    await expect(runWithWindowsMxcWorkerParent(parent, () => spawnWorker({ ...spec, pluginId: "other" }),
      undefined, undefined, dependency)).rejects.toBeInstanceOf(MxcImagePathUnverifiedError);
    await expect(runWithWindowsMxcWorkerParent(parent, () => spawnWorker(spec), undefined, undefined, dependency)).rejects.toBe(STOP_AT_REQUEST);
    expectAdmitted(PLUGIN_MATCH);
    assertMxcExtensionRequest(outcome);
    expect(captured[0]?.dependency).toBe(dependency);
    const dependencies = win32.join(home, "runtime", "plugin-deps");
    const underDependencies = (path: string) => isWindowsPathAtOrUnder(path, dependencies);
    expect(outcome.filesystem.readonlyPaths.filter(underDependencies)).toEqual([root]);
    expect(outcome.filesystem.readwritePaths.filter(underDependencies)).toEqual([]);
    expect(captured[0]?.allowRead?.filter(underDependencies)).toEqual([root]);
    const start = { version: 1, generation: "a".repeat(64), sequence: 0, type: "start", request: outcome, sealedDependency: dependency.pin } as const;
    expect(encodeMxcFrame(start, Buffer.alloc(32), "host", "windows-extension")).toBeInstanceOf(Buffer);
    expect(() => encodeMxcFrame({ ...start, sealedDependency: { ...dependency.pin, root: win32.dirname(root) } },
      Buffer.alloc(32), "host", "windows-extension")).toThrow();
    expect(() => encodeMxcFrame({ ...start, managedPythonImage: path, managedPythonImageSha256: "a".repeat(64) },
      Buffer.alloc(32), "host", "windows-extension")).toThrow();

    const other = win32.join(dependencies, "other", "media", sealKey);
    const sibling = win32.join(win32.dirname(root), "e".repeat(64));
    for (const dir of [other, sibling]) mkdirSync(dir, { recursive: true });
    const candidates = [dependencies, win32.dirname(win32.dirname(root)), win32.dirname(root), other, sibling, root, win32.dirname(path)];
    const admittedReads = (binding?: WindowsDependencyWorker) => withLocalityDecision(() => {
      const { model } = admitMxcExtensionFilesystem({ allowRead: candidates, allowWrite: [] }, undefined, undefined, binding);
      return rankMxcFilesystem(model).readonly.filter(underDependencies);
    });
    expect(admittedReads()).toEqual([]);
    expect(admittedReads(dependency)).toEqual([root]);
  });

  it.each([undefined, WORKSPACE, SYSTEM32])("checks stdio server admission with fixture root %s", async root => {
    if (root === WORKSPACE) oversizedRoot = root;
    const id = "fixture";
    const command = root === SYSTEM32 ? SYSTEM_IMAGE : IMAGE;
    const client = new McpClient({
      id, transport: "stdio", command, sandboxRoot: WORKSPACE, ...(root === SYSTEM32 ? {} : { bundledPayloadRoot: RESOURCES }),
    }, governanceWithPolicy(buildPolicy([stdioApproval(id, command)])), new ToolRegistry(), unusedNetworkFetch);
    try {
      if (root === SYSTEM32) {
        await expect(client.connect()).rejects.toThrow(new MxcImagePathUnverifiedError().message);
        expect(outcome).toBeInstanceOf(MxcImagePathUnverifiedError);
      } else if (root === WORKSPACE) {
        await expect(client.connect()).rejects.toThrow(budgetMessage(root));
        expectBudgetRefusal(root);
      } else {
        await expect(client.connect()).rejects.toThrow(STOP_AT_REQUEST.message);
        expectAdmitted();
      }
    } finally {
      await client.disconnect();
    }
  });

  it("admits the bundled plugin script hook", async () => {
    const command = win32.join(PLUGIN, "hook.exe");
    writeFixture(command);
    const result = await runOneHookScript({
      id: "sample:pre", hookType: "pre", command: [command], hookPath: command, configDir: PLUGIN, source: "config",
      pluginOwner: { pluginId: "sample", pluginVersion: "1.0.0", activationId: "a", generationId: "gen", localId: "pre", fingerprint: "fixture" },
      confinement: { kind: "bundled", pluginId: "sample", dataDir: PLUGIN_DATA, generationRoot: PLUGIN },
    }, HOOK_PAYLOAD, { cwd: WORKSPACE });
    expect(captured, result.reason).toHaveLength(1);
    expectAdmitted(PLUGIN_MATCH);
  });

  describe("a package's own generation", () => {
    const RUNTIME = win32.join(AVE_HOME, "runtime");
    const GENERATIONS = win32.join(RUNTIME, "local-generations");
    const GENERATION = win32.join(GENERATIONS, "a".repeat(64), "component-0");
    const SIBLING = win32.join(GENERATIONS, "b".repeat(64), "component-0");
    const PACKAGES = win32.join(AVE_HOME, "packages");
    const INSTALLED = win32.join(PACKAGES, "agent-plugin", "a".repeat(64));
    const inPackageStorage = (path: string) => [RUNTIME, PACKAGES].some((root) => isWindowsPathAtOrUnder(path, root));

    beforeEach(() => {
      for (const root of [GENERATION, SIBLING, INSTALLED]) writeFixture(win32.join(root, "hook.exe"));
      writeFixture(win32.join(RUNTIME, "example-tool", "tool.exe"));
    });

    const expectOnlyPackageRead = (generation: string) => {
      if (outcome instanceof Error) throw outcome;
      assertMxcExtensionRequest(outcome);
      expect(outcome.filesystem.readonlyPaths.filter(inPackageStorage)).toEqual([generation]);
      expect(outcome.filesystem.readwritePaths.filter(inPackageStorage)).toEqual([]);
    };

    it.each([["a local", GENERATION], ["an installed", INSTALLED]])("is the only package storage %s package's hook reads, never writes", async (_label, generation) => {
      const command = win32.join(generation, "hook.exe");
      const result = await runOneHookScript({
        id: "local:pre", hookType: "pre", command: [command], hookPath: command, configDir: generation, source: "config",
        pluginOwner: { pluginId: "local-agent-plugin/sample", pluginVersion: "1.0.0", activationId: "a", generationId: "a".repeat(64), localId: "0", fingerprint: "fixture" },
        confinement: { kind: "bundled", pluginId: "local-agent-plugin/sample", dataDir: PLUGIN_DATA, generationRoot: generation },
      }, HOOK_PAYLOAD, { cwd: WORKSPACE });
      expect(captured, result.reason).toHaveLength(1);
      expectOnlyPackageRead(generation);
    });

    it.each([
      ["is the only package storage a local package's MCP server reads, never writes", GENERATION, STOP_AT_REQUEST.message],
      ["stays closed to a server that only names a program inside it", undefined, "must already be admitted"],
    ])("%s", async (_label, bundledPayloadRoot, message) => {
      const id = "local-fixture";
      const command = win32.join(GENERATION, "hook.exe");
      const client = new McpClient({ id, transport: "stdio", command, ...(bundledPayloadRoot ? { cwd: GENERATION, bundledPayloadRoot } : {}) },
        governanceWithPolicy(buildPolicy([stdioApproval(id, command)])), new ToolRegistry(), unusedNetworkFetch);
      try {
        await expect(client.connect()).rejects.toThrow(message);
        expect(captured).toHaveLength(1);
        if (bundledPayloadRoot) expectOnlyPackageRead(bundledPayloadRoot);
      } finally {
        await client.disconnect();
      }
    });

    it("withholds every other package's generation and their folder, and refuses a write", () => {
      const admit = (allowRead: readonly string[], allowWrite: readonly string[], packageProcess: boolean, own = GENERATION) =>
        withLocalityDecision(() => rankMxcFilesystem(admitMxcExtensionFilesystem({ allowRead, allowWrite },
          { readRoots: [own], writeRoots: [], hostStorageRoots: [] }, undefined, undefined, packageProcess).model));
      const reads = [GENERATION, SIBLING, GENERATIONS, win32.join(RUNTIME, "example-tool"), RESOURCES];
      expect(admit(reads, [], true).readonly.filter(inPackageStorage)).toEqual([GENERATION]);
      expect(admit(reads, [], true, SIBLING).readonly.filter(inPackageStorage)).toEqual([SIBLING]);
      expect(admit(reads, [], false).readonly.filter(inPackageStorage)).toEqual([]);
      expect(() => admit([GENERATION], [GENERATION], true)).toThrow(/captured write roots/);
    });
  });

  it.each([undefined, WORKSPACE, SYSTEM32])("checks user script hook admission with fixture root %s", async root => {
    if (root === WORKSPACE) oversizedRoot = root;
    const command = root === SYSTEM32 ? SYSTEM_IMAGE : IMAGE;
    const plan = __issueHostShellExecutionPlanForTest(buildHostShellExecutionPlan({
      platform: "win32", requestedSandbox: true, shellSubstrate: "mxc",
      activeCapability: { kind: "os-sandbox", confidence: "verified", platform: "win32", reason: "fixture",
        confines: { filesystem: true, process: true, network: true } },
    }));
    driveFixture.shellPlan = plan;
    const result = await runOneHookScript({
      id: "user:pre", hookType: "pre", command: [command], hookPath: command, configDir: WORKSPACE, source: "config",
    }, HOOK_PAYLOAD, { cwd: WORKSPACE, authorizeCommand: async () => ({ decision: "allow", reason: "fixture", plan }) });
    expect(captured, result.reason).toHaveLength(1);
    if (root === SYSTEM32) {
      expect(outcome).toBeInstanceOf(MxcImagePathUnverifiedError);
      expect(result).toMatchObject({ decision: "deny", reason: expect.stringContaining("image-path-unverified") });
    } else if (root === WORKSPACE) expectBudgetRefusal(root);
    else expectAdmitted();
  });

  it("admits local inference with its private staging HOME as cwd", async () => {
    oversizedRoot = SYSTEM32;
    await expect(runInferenceChild(WORKSPACE, { kind: "embed", text: "fixture" }, new AbortController().signal))
      .rejects.toBe(STOP_AT_REQUEST);
    expectAdmitted();
    expect(captured[0]?.filesystemOwnership.readRoots).toEqual([INSTALL]);
    expect(outcome).toMatchObject({ workingDirectory: captured[0]?.home });
  });
});

describe("Windows shell request admission", () => {
  it.each(["command", "parser", "oversized workspace", "sealed read", "sealed write", "local package read", "local package write"] as const)("ranks the production PowerShell filesystem for %s", mode => {
    const parser = mode === "parser";
    const runtimeRoot = mxcRuntimeRootFloorPath();
    const home = win32.join(runtimeRoot, "homes", "ave-shell-fixture");
    const deny = win32.join(WORKSPACE, "workspace.pem");
    writeFixture(deny);
    mkdirSync(win32.join(home, ".ave"), { recursive: true });
    recordIssuedContainerHome(home, runtimeRoot);
    liveSandboxProcessHomes.add(home);
    try {
      const write = parser ? [home] : [WORKSPACE, home];
      const readPolicy = getBuiltinShellReadPolicy([WORKSPACE, ...write], PROFILE, home, undefined, "mxc");
      const { filesystem } = _powerShellMxcFilesystemForTest(write, readPolicy, getDefaultSensitiveWriteDenyPaths());
      const rank = () => observeMxcShellFilesystem({ closedFiles: undefined,
        cwd: WORKSPACE, sandboxHome: home, filesystem,
        ...(parser ? { rowScope: [WORKSPACE, home] } : {}),
      });
      if (mode.startsWith("sealed") || mode.startsWith("local package")) {
        const cwd = mode.startsWith("sealed") ? win32.join(AVE_HOME, "runtime", "plugin-deps", "sample", "media", "a".repeat(64))
          : win32.join(AVE_HOME, "runtime", "local-generations", "a".repeat(64), "component-0");
        mkdirSync(cwd, { recursive: true });
        const { observation: { grants } } = observeMxcShellFilesystem({ closedFiles: undefined,
          cwd, sandboxHome: home, filesystem: {
            ...filesystem, allowRead: [...filesystem.allowRead, cwd],
            allowWrite: mode.endsWith("write") ? [...filesystem.allowWrite, cwd] : filesystem.allowWrite,
          },
        });
        expect(grants.readonly).not.toContain(cwd);
        expect(grants.readwrite).not.toContain(cwd);
        expect(() => buildMxcShellRequest({
          commandLine: powerShellMxcCommandLine(WINDOWS, "Write-Output fixture", cwd), cwd,
          grants, env: { SYSTEMROOT: WINDOWS, LOCALAPPDATA: home }, proxyUrl: PROXY, timeoutMs: 1_000,
        })).toThrow("MXC working directory must lie inside a granted path");
        return;
      }
      if (mode === "oversized workspace") {
        oversizedRoot = WORKSPACE;
        expect(rank).toThrow(budgetMessage(WORKSPACE));
        expect(entriesRead).toBeGreaterThanOrEqual(20_001);
        return;
      }
      const { observation: { grants } } = rank();
      const request = buildMxcShellRequest({
        commandLine: powerShellMxcCommandLine(WINDOWS, "Write-Output fixture", WORKSPACE), cwd: WORKSPACE,
        grants, env: { SYSTEMROOT: WINDOWS, LOCALAPPDATA: home }, proxyUrl: PROXY, timeoutMs: 1_000,
      });
      expectSafeRoots([...filesystem.allowRead, ...filesystem.allowWrite]);
      expectSafeRoots([...request.filesystem.readonlyPaths, ...request.filesystem.readwritePaths]);
      expect(request.filesystem.readwritePaths).toContain(home);
      expect(request.filesystem[parser ? "readonlyPaths" : "readwritePaths"]).toContain(WORKSPACE);
      expect(request.filesystem.deniedPaths).toContain(deny);
      expect(entriesRead).toBeGreaterThan(0);
      expect(entriesRead).toBeLessThan(1_000);
    } finally {
      forgetIssuedContainerHome(home);
      liveSandboxProcessHomes.delete(home);
    }
  });
});
