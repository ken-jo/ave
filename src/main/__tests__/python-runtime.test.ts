vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));
// Fixture host resources hold only uv metadata; the path-facts helper still runs from the source tree.
vi.mock("../windows-paths/path-kind-launcher.js", async (original) => {
  const actual = await original<typeof import("../windows-paths/path-kind-launcher.js")>();
  const path = await vi.importActual<typeof import("node:path")>("node:path");
  const helper = actual.windowsPathKindHelperIn(path.resolve("resources"));
  return { ...actual, withWindowsPathKindHelper: <T>(launch: (path: string) => T) => launch(helper) };
});

// Filesystem and child processes are mocked; no Python installation is used.

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import type { SpawnOptionsWithoutStdio } from "node:child_process";
import type { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, type as osType } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { resolveUvTarget } from "../../../scripts/uv-targets.mjs";
import { _resetAveHomePrivacyForTest, aveHome } from "../../shared/ave-home.js";
import { configureHostResources } from "../host-resources.js";
import { initializeAveHomeFixture, protectAveHomeFixture } from "../../__tests__/support/ave-home-privacy.js";
import { canCreateSymlinks } from "../../__tests__/support/symlink-capability.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    access: vi.fn(),
    readFile: vi.fn(),
    mkdir: vi.fn().mockResolvedValue(undefined),
    appendFile: vi.fn().mockResolvedValue(undefined),
    writeFile: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    chmod: vi.fn().mockResolvedValue(undefined),
    readdir: vi.fn().mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
  };
});

// Only spawn is faked; the real module stays for the ACL helper, so the code under test also reaches real execFile.
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: vi.fn(),
}));

// The simulated drive's DACLs are not the owner-only boundary boot writes, so a case that only fakes win32 to reach a Windows
// branch stands in for boot's boundary with `boundaryCreatedByBoot`; the missing-boundary case keeps the real guard.
const runtimeBoundary = vi.hoisted(() => ({ createdByBoot: false }));
vi.mock("../../shared/ave-home.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/ave-home.js")>();
  return { ...actual, assertAveHomeRuntimeBoundary: (home?: string) => {
    if (!runtimeBoundary.createdByBoot) actual.assertAveHomeRuntimeBoundary(home);
  } };
});
function boundaryCreatedByBoot(): void { runtimeBoundary.createdByBoot = true; }

function configurePackagedHostResources(resourcesPath: string): void {
  // The real host, not the simulated platform: Windows path facts run the native helper.
  if (osType() === "Windows_NT") {
    cpSync(path.resolve("resources/windows-path-kind"), path.join(resourcesPath, "windows-path-kind"), { recursive: true });
  }
  configureHostResources({ resourcePath: resourcesPath, isPackaged: true });
}

import * as fsMock from "node:fs/promises";
import * as pathFacts from "../../shared/windows-path-facts.js";
import * as cpMock from "node:child_process";

const mockedAccess = vi.mocked(fsMock.access);
const mockedReadFile = vi.mocked(fsMock.readFile);
const mockedSpawn = vi.mocked(cpMock.spawn);

function normalizePathForAssert(value: string): string {
  return value.replace(/\\/g, "/").replace(/^[A-Z]:/i, "");
}

function expectArgsToContainPath(args: string[], expectedPath: string): void {
  expect(args.map(normalizePathForAssert)).toContain(normalizePathForAssert(path.normalize(expectedPath)));
}

function expectArgsNotToContainPath(args: string[], expectedPath: string): void {
  expect(args.map(normalizePathForAssert)).not.toContain(normalizePathForAssert(path.normalize(expectedPath)));
}

function expectedRuntimePath(...segments: string[]): string {
  const aveRoot = process.env.AVE_HOME ?? path.join(homedir(), ".ave");
  return normalizePathForAssert(path.join(aveRoot, "runtime", ...segments));
}

// 성공하는 spawn 프로세스 mock을 반환한다. stdout으로 stdoutData를 방출한 뒤 exit 0.
function makeSpawnMock(stdoutData = "ok\n", exitCode = 0) {
  const stdout = {
    on: vi.fn((event: string, cb: (chunk: Buffer) => void) => {
      if (event === "data") setTimeout(() => cb(Buffer.from(stdoutData)), 0);
    }),
  };
  const stderr = {
    on: vi.fn((_event: string, _cb: unknown) => {}),
  };
  const proc = {
    stdout,
    stderr,
    on: vi.fn((event: string, cb: (code: number | null) => void) => {
      if (event === "close") setTimeout(() => cb(exitCode), 0);
    }),
  };
  return proc as unknown as ReturnType<typeof cpMock.spawn>;
}

function makeSpawnMockWithStderr(stderrChunks: string[], stdoutData = "", exitCode = 0) {
  const stdout = {
    on: vi.fn((event: string, cb: (chunk: Buffer) => void) => {
      if (event === "data" && stdoutData.length > 0) setTimeout(() => cb(Buffer.from(stdoutData)), 0);
    }),
  };
  const stderr = {
    on: vi.fn((event: string, cb: (chunk: Buffer) => void) => {
      if (event !== "data") return;
      stderrChunks.forEach((chunk, index) => {
        setTimeout(() => cb(Buffer.from(chunk)), index);
      });
    }),
  };
  const proc = {
    stdout,
    stderr,
    on: vi.fn((event: string, cb: (code: number | null) => void) => {
      if (event === "close") setTimeout(() => cb(exitCode), stderrChunks.length + 1);
    }),
  };
  return proc as unknown as ReturnType<typeof cpMock.spawn>;
}

// 실패하는 spawn mock (non-zero exit).
function makeSpawnFailMock(exitCode = 1, stderrMsg = "some error") {
  const stdout = {
    on: vi.fn((_event: string, _cb: unknown) => {}),
  };
  const stderr = {
    on: vi.fn((event: string, cb: (chunk: Buffer) => void) => {
      if (event === "data") setTimeout(() => cb(Buffer.from(stderrMsg)), 0);
    }),
  };
  const proc = {
    stdout,
    stderr,
    on: vi.fn((event: string, cb: (code: number | null) => void) => {
      if (event === "close") setTimeout(() => cb(exitCode), 0);
    }),
  };
  return proc as unknown as ReturnType<typeof cpMock.spawn>;
}

function setupPythonRuntimeSetupSpawns(): void {
  mockedAccess
    .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined);
  mockedSpawn
    .mockReturnValueOnce(makeSpawnMock("uv 0.13.9\n"))
    .mockReturnValueOnce(makeSpawnMock(""))
    .mockReturnValueOnce(makeSpawnMock(""))
    .mockReturnValueOnce(makeSpawnMock("3.12.3\n"));
}

import {
  buildPipSyncArgs,
  buildPipSyncFallbackArgs,
  PythonRuntimeBootstrapper,
  uvProxyEnvFromPacResolutions,
} from "../python-runtime.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { t } from "../../i18n/index.js";
import { closeProxyDoor, configureProxyDoor, proxyDoorUrl } from "../proxy-door.js";

function makeBrowserWindow() {
  return {
    webContents: {
      send: vi.fn(),
    },
  } as unknown as import("electron").BrowserWindow;
}

describe("buildPipSyncArgs", () => {
  it("keeps the co-located cache first and only builds a Windows fallback", () => {
    const lockFile = "/installed/local-indexer/python-requirements.lock";
    const pythonPath = "/runtime/python.exe";

    expect(buildPipSyncArgs(lockFile, pythonPath)).toEqual([
      "pip",
      "sync",
      lockFile,
      "--python",
      pythonPath,
    ]);
    expect(buildPipSyncFallbackArgs(lockFile, pythonPath, "win32")).toEqual([
      "pip",
      "sync",
      lockFile,
      "--python",
      pythonPath,
      "--no-cache",
      "--link-mode",
      "copy",
    ]);
    expect(buildPipSyncFallbackArgs(lockFile, pythonPath, "darwin")).toBeNull();
  });
});

describe("uvProxyEnvFromPacResolutions", () => {
  it("says nothing when the OS routes every host directly", () => {
    // The common machine. No variables is not "we gave up" — it is the configuration, stated.
    expect(uvProxyEnvFromPacResolutions([
      ["https://pypi.org/simple/", "DIRECT"],
      ["https://files.pythonhosted.org/", "DIRECT"],
    ])).toEqual({});
  });

  it("carries the one proxy and names the hosts that bypass it", () => {
    expect(uvProxyEnvFromPacResolutions([
      ["https://pypi.org/simple/", "PROXY proxy.example.com:8080"],
      ["https://files.pythonhosted.org/", "PROXY proxy.example.com:8080; DIRECT"],
      ["https://astral.sh/", "DIRECT"],
    ])).toEqual({
      HTTP_PROXY: "http://proxy.example.com:8080",
      HTTPS_PROXY: "http://proxy.example.com:8080",
      NO_PROXY: "astral.sh",
    });
  });

  it("refuses to guess when two hosts route through different proxies", () => {
    // `HTTP_PROXY` is one value for all hosts, so per-host routing cannot be expressed. Picking one would send the other host's traffic somewhere the
    // configuration did not choose.
    expect(() => uvProxyEnvFromPacResolutions([
      ["https://pypi.org/simple/", "PROXY one.example.com:8080"],
      ["https://astral.sh/", "PROXY two.example.com:3128"],
    ])).toThrow(t("be_pythonRuntime.errProxyRoutesIncompatible"));
  });

  it("refuses a proxy kind these variables cannot express", () => {
    expect(() => uvProxyEnvFromPacResolutions([
      ["https://pypi.org/simple/", "SOCKS4 legacy.example.com:1080"],
    ])).toThrow(t("be_pythonRuntime.errProxyRouteUnsupported", { host: "pypi.org" }));
  });

  it("maps each expressible kind onto its scheme", () => {
    expect(uvProxyEnvFromPacResolutions([["https://pypi.org/", "HTTPS secure.example.com:443"]]))
      .toMatchObject({ HTTPS_PROXY: "https://secure.example.com:443" });
    expect(uvProxyEnvFromPacResolutions([["https://pypi.org/", "SOCKS5 socks.example.com:1080"]]))
      .toMatchObject({ HTTPS_PROXY: "socks5://socks.example.com:1080" });
  });
});

describe("PythonRuntimeBootstrapper", () => {
  beforeAll(() => protectAveHomeFixture(process.env.AVE_HOME!));
  // Real on-disk plugin roots created by registry-discovery cases.
  const registryTempRoots: string[] = [];

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.mocked(fsMock.mkdir).mockResolvedValue(undefined);
    vi.mocked(fsMock.appendFile).mockResolvedValue(undefined);
    vi.mocked(fsMock.writeFile).mockResolvedValue(undefined);
    vi.mocked(fsMock.rename).mockResolvedValue(undefined);
    vi.mocked(fsMock.chmod).mockResolvedValue(undefined);
    mockedReadFile.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    // readdir default — repairLegacyUvBinaries calls readdir on uvRuntimeDir; most tests don't care, so default to ENOENT (no uv binaries) and let sweep
    // tests override per-case.
    vi.mocked(fsMock.readdir).mockRejectedValue(
      Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
    );
    configureHostResources({ resourcePath: path.resolve("resources"), isPackaged: false });
    // Boot creates the runtime boundary; Windows runtime setup refuses to recreate it.
    await initializeAveHomeFixture(process.env.AVE_HOME!);
    runtimeBoundary.createdByBoot = false;
  });

  afterEach(async () => {
    _resetAveHomePrivacyForTest();
    vi.restoreAllMocks();
    while (registryTempRoots.length > 0) {
      await cleanupTmpDir(registryTempRoots.pop()!);
    }
  });

  it(".ready sentinel이 존재하면 spawn 없이 즉시 resolve한다", async () => {
    // access → sentinel 존재 (resolve without error)
    mockedAccess.mockResolvedValue(undefined);

    const bootstrapper = new PythonRuntimeBootstrapper();
    const win = makeBrowserWindow();
    const result = await bootstrapper.ensureReady(win);

    // spawn이 전혀 호출되지 않아야 함
    expect(mockedSpawn).not.toHaveBeenCalled();

    // 결과에 pythonPath, venvPath 포함
    expect(result.pythonPath).toBeTruthy();
    expect(result.venvPath).toBeTruthy();
    expect(result.pythonPath).toContain("python");

    // IPC로 ready 상태 발행
    expect(win.webContents.send).toHaveBeenCalledWith(
      "bootstrap.status",
      expect.objectContaining({ phase: "ready", pct: 100 })
    );
  });

  it.runIf(process.platform === "win32" && process.arch === "x64")("rebuilds an unverified Python runtime and shares the verified setup", async () => {
    const realFs = await vi.importActual<typeof fsMock>("node:fs/promises");
    mockedAccess.mockImplementation(realFs.access);
    mockedReadFile.mockImplementation(realFs.readFile);
    vi.mocked(fsMock.mkdir).mockImplementation(realFs.mkdir);
    vi.mocked(fsMock.writeFile).mockImplementation(realFs.writeFile);
    vi.mocked(fsMock.rename).mockImplementation(realFs.rename);

    const pin = resolveUvTarget("win32", "x64").managedPython;
    if (!pin) throw new Error("Expected the Windows managed Python pin");
    const pluginDir = mkdtempSync(path.join(tmpdir(), "managed python plugin "));
    registryTempRoots.push(pluginDir);
    const manifestPath = path.join(pluginDir, "plugin.json");
    const lock = "fixture==1.0\n";
    writeFileSync(path.join(pluginDir, "python-requirements.lock"), lock);
    const digest = createHash("sha256").update(lock).digest("hex");
    const environment = path.join(aveHome(), "runtime", "python-envs", `win32-x64-py312-${digest.slice(0, 24)}`);
    const expectedImage = path.join(environment, "python", pin.key, "python.exe");
    const venv = path.join(environment, "venv");
    const ready = path.join(venv, ".ready");
    mkdirSync(venv, { recursive: true });
    writeFileSync(ready, "{}");

    mockedSpawn
      .mockImplementationOnce((_command, args, options) => {
        expect(args).toEqual(["python", "install", pin.key, "--no-bin", "--no-registry", "--no-config", "--no-cache"]);
        const install = (options as SpawnOptionsWithoutStdio).env?.UV_PYTHON_INSTALL_DIR;
        if (!install) throw new Error("Expected a fresh download directory");
        expect(existsSync(install)).toBe(false);
        expect(existsSync(ready)).toBe(false);
        const build = path.join(install, pin.key);
        mkdirSync(build, { recursive: true });
        writeFileSync(path.join(build, "python.exe"), "base image fixture");
        return makeSpawnMock();
      })
      .mockImplementationOnce((_command, args) => {
        expect(args).toEqual(["venv", venv, "--python", expectedImage, "--no-config", "--no-python-downloads"]);
        return makeSpawnMock();
      })
      .mockReturnValueOnce(makeSpawnMock())
      .mockImplementationOnce((command, args) => {
        expect(command).toBe(expectedImage);
        expect((args as string[]).slice(0, 4)).toEqual(["-I", "-S", "-B", "-c"]);
        expect(existsSync(ready)).toBe(false);
        return makeSpawnMock(pin.key.split("-")[1]);
      });

    const prepare = () => new PythonRuntimeBootstrapper().ensureReadyForPluginManifest(manifestPath, null, undefined, true);
    const [first, joined] = await Promise.all([prepare(), prepare()]);
    expect(first?.managedPython?.image).toBe(expectedImage);
    expect(joined?.managedPython?.image).toBe(expectedImage);
    const pythonDir = path.dirname(path.dirname(expectedImage));
    const [bootstrap, ...duplicates] = readdirSync(pythonDir).filter(name => name.startsWith("ave-selfpipe-"));
    if (!bootstrap) throw new Error("Expected the prepared bootstrap file");
    expect(duplicates).toEqual([]);
    const bootstrapPath = path.join(pythonDir, bootstrap);
    expect(bootstrap).toBe(`ave-selfpipe-${createHash("sha256").update(readFileSync(bootstrapPath)).digest("hex")}.py`);
    const identity = statSync(bootstrapPath, { bigint: true });
    expect(JSON.parse(readFileSync(ready, "utf8"))).toMatchObject({ lockDigest: digest, target: "win32-x64",
      build: pin.key, archiveSha256: pin.sha256, uvSha256: pin.uvBinarySha256 });
    expect((await prepare())?.managedPython?.image).toBe(expectedImage);
    expect(statSync(bootstrapPath, { bigint: true })).toMatchObject({ ino: identity.ino, mtimeNs: identity.mtimeNs });
    expect(mockedSpawn).toHaveBeenCalledTimes(4);
  });

  it.runIf(process.platform === "win32" && process.arch === "x64")("requires current packaged digest evidence to reuse managed Python", async () => {
    const realFs = await vi.importActual<typeof fsMock>("node:fs/promises");
    mockedAccess.mockImplementation(realFs.access);
    mockedReadFile.mockImplementation(realFs.readFile);

    const target = resolveUvTarget("win32", "x64");
    const pin = target.managedPython;
    if (!pin) throw new Error("Expected the Windows managed Python pin");
    const fixture = mkdtempSync(path.join(tmpdir(), "managed python warm "));
    registryTempRoots.push(fixture);
    const resourcesPath = path.join(fixture, "resources");
    const uvDir = path.join(resourcesPath, "uv", target.dir);
    const metadata = path.join(uvDir, "uv.meta.json");
    mkdirSync(uvDir, { recursive: true });
    configureHostResources({ resourcePath: resourcesPath, isPackaged: true });

    const lock = "warm-fixture==1.0\n";
    writeFileSync(path.join(fixture, "python-requirements.lock"), lock);
    const lockDigest = createHash("sha256").update(lock).digest("hex");
    const environment = path.join(aveHome(), "runtime", "python-envs", `${target.dir}-py312-${lockDigest.slice(0, 24)}`);
    const image = path.join(environment, "python", pin.key, "python.exe");
    const venv = path.join(environment, "venv");
    mkdirSync(path.dirname(image), { recursive: true });
    mkdirSync(venv, { recursive: true });
    writeFileSync(image, "base image fixture");
    writeFileSync(path.join(venv, ".ready"), JSON.stringify({
      lockDigest, target: target.dir, build: pin.key, archiveSha256: pin.sha256, uvSha256: pin.uvBinarySha256,
    }));

    const prepare = () => new PythonRuntimeBootstrapper().ensureReadyForPluginManifest(path.join(fixture, "plugin.json"), null, undefined, true);
    writeFileSync(metadata, JSON.stringify({ binarySha256: pin.uvBinarySha256, managedPython: pin }));
    const ready = await prepare();
    expect(ready).toMatchObject({ managedPython: { image } });
    const pythonDir = path.dirname(path.dirname(image));
    const bootstrap = readdirSync(pythonDir).find(name => name.startsWith("ave-selfpipe-"));
    const managedPython = ready?.managedPython;
    if (!bootstrap || !managedPython) throw new Error("Expected a bootstrap for the existing-ready runtime");
    const bootstrapPath = path.join(pythonDir, bootstrap);
    const contents = readFileSync(bootstrapPath);
    const unverified = { code: "managed-python-unverified", reason: expect.any(String) };
    unlinkSync(bootstrapPath);
    expect(() => managedPython.assertCurrent()).toThrow(expect.objectContaining(unverified));
    await expect(prepare()).resolves.toMatchObject({ managedPython: { image } });
    expect(readFileSync(bootstrapPath)).toEqual(contents);
    const changed = Buffer.from(contents);
    changed[0] = changed.readUInt8(0) ^ 1;
    for (const invalid of [changed, contents.subarray(0, -1), Buffer.concat([contents, Buffer.from("x")])]) {
      writeFileSync(bootstrapPath, invalid);
      await expect(prepare()).rejects.toMatchObject(unverified);
      expect(readFileSync(bootstrapPath)).toEqual(invalid);
    }
    writeFileSync(bootstrapPath, contents);

    const { sha256: _digest, ...withoutDigest } = pin;
    writeFileSync(metadata, JSON.stringify({ binarySha256: pin.uvBinarySha256, managedPython: withoutDigest }));
    await expect(prepare()).rejects.toMatchObject({ code: "managed-python-unverified" });

    writeFileSync(metadata, JSON.stringify({ binarySha256: "0".repeat(64), managedPython: pin }));
    await expect(prepare()).rejects.toMatchObject({ code: "managed-python-unverified" });
    expect(mockedSpawn).not.toHaveBeenCalled();
  });

  it("gives uv the machine's proxy and trust store, and gives the verifier neither", async () => {
    // `uv` is the only child here that touches the network: it downloads a CPython build and the locked wheels. The import verifier runs entirely offline,
    // so it gets no egress environment at all — the asymmetry is the point, and asserting it keeps a later edit from widening the grant.
    const manifestPath = "/installed/local-indexer/plugin.json";
    setupPythonRuntimeSetupSpawns();

    const resolveOsProxy = vi.fn(async (url: string) =>
      url.includes("astral.sh") ? "DIRECT" : "PROXY proxy.example.com:8080");
    const bootstrapper = new PythonRuntimeBootstrapper({
      pluginManifestPaths: [manifestPath],
      resolveOsProxy,
    });
    await bootstrapper.ensureReady(makeBrowserWindow());

    const uvCall = mockedSpawn.mock.calls.find(
      ([, args]) => (args as string[]).includes("venv"),
    );
    if (!uvCall) throw new Error("Missing uv process");
    const uvEnv = (uvCall[2] as SpawnOptionsWithoutStdio).env!;
    expect(uvEnv.HTTP_PROXY).toBe("http://proxy.example.com:8080");
    expect(uvEnv.HTTPS_PROXY).toBe("http://proxy.example.com:8080");
    expect(uvEnv.NO_PROXY?.split(",")).toEqual(expect.arrayContaining(["astral.sh", "releases.astral.sh"]));
    expect(uvEnv.UV_SYSTEM_CERTS).toBe("1");
    expect(uvEnv.UV_NATIVE_TLS).toBeUndefined();
    // Derived, never inherited: nothing here came from this process's own env.
    expect(uvEnv.SSL_CERT_FILE).toBeUndefined();

    const verifyCall = mockedSpawn.mock.calls.find(
      ([, args]) => (args as string[]).some((arg) => arg === "-c"),
    );
    if (!verifyCall) throw new Error("Missing Python verification");
    const verifyEnv = (verifyCall[2] as SpawnOptionsWithoutStdio).env!;
    expect(verifyEnv.HTTP_PROXY).toBeUndefined();
    expect(verifyEnv.HTTPS_PROXY).toBeUndefined();
    expect(verifyEnv.UV_SYSTEM_CERTS).toBeUndefined();
    expect(verifyEnv.UV_CACHE_DIR).toBeUndefined();
    expect(verifyEnv.UV_LINK_MODE).toBeUndefined();
    for (const spawnOptions of [uvCall[2], verifyCall[2]]) {
      expect(spawnOptions).toMatchObject({ windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      expect(spawnOptions?.detached).not.toBe(true);
    }

    expect(resolveOsProxy).toHaveBeenCalledWith("https://releases.astral.sh/github/python-build-standalone/releases/download/");
    expect(resolveOsProxy).toHaveBeenCalledTimes(5);
  });

  it("gives uv Ave's door while a proxy is entered, and asks the computer for nothing", async () => {
    const manifestPath = "/installed/local-indexer/plugin.json";
    setupPythonRuntimeSetupSpawns();
    const resolveOsProxy = vi.fn(async () => "DIRECT");
    configureProxyDoor({ inUse: () => true, routes: async () => [] });
    try {
      await new PythonRuntimeBootstrapper({ pluginManifestPaths: [manifestPath], resolveOsProxy }).ensureReady(makeBrowserWindow());
      const uvCall = mockedSpawn.mock.calls.find(([, args]) => (args as string[]).includes("venv"));
      const door = await proxyDoorUrl() ?? "";
      expect(uvCall?.[2]).toMatchObject({ env: { HTTPS_PROXY: door, HTTP_PROXY: door, UV_SYSTEM_CERTS: "1" } });
      // Other programs can read a command line.
      expect(JSON.stringify(mockedSpawn.mock.calls.map(([command, args]) => [command, args]))).not.toContain(new URL(door).password);
      expect(resolveOsProxy).not.toHaveBeenCalled();
    } finally {
      await closeProxyDoor();
      configureProxyDoor({ inUse: () => false, routes: async () => [] });
    }
  });

  it.each([
    ["different proxy", "PROXY mirror.example.com:3128"],
    ["direct parent domain", "PROXY proxy.example.com:8080"],
    ["rejected lookup", new Error("PAC fixture failed")],
  ])("stops provisioning when the mirror has a %s route", async (scenario, mirrorRoute) => {
    setupPythonRuntimeSetupSpawns();
    const resolveOsProxy = vi.fn(async (url: string) => {
      const host = new URL(url).hostname;
      if (host === "releases.astral.sh") {
        if (mirrorRoute instanceof Error) throw mirrorRoute;
        return mirrorRoute;
      }
      if (host === "astral.sh" && scenario === "direct parent domain") return "DIRECT";
      return "PROXY proxy.example.com:8080";
    });
    const bootstrapper = new PythonRuntimeBootstrapper({
      lockFilePath: "/installed/local-indexer/python-requirements.lock",
      resolveOsProxy,
    });

    const message = mirrorRoute instanceof Error
      ? t("be_pythonRuntime.errProxyRouteLookupFailed", { host: "releases.astral.sh" })
      : t("be_pythonRuntime.errProxyRoutesIncompatible");
    await expect(bootstrapper.ensureReady(null)).rejects.toThrow(message);
    expect(resolveOsProxy).toHaveBeenCalledWith("https://pypi.org/simple/");
    expect(mockedSpawn).not.toHaveBeenCalled();
  });

  it(".ready sentinel이 없으면 uv spawn을 호출한다", async () => {
    const manifestPath = "/installed/local-indexer/plugin.json";
    const lockFilePath = "/installed/local-indexer/python-requirements.lock";
    // access 첫 호출(sentinel): ENOENT, 이후 uv binary, plugin-adjacent lockfile: OK
    setupPythonRuntimeSetupSpawns();

    const bootstrapper = new PythonRuntimeBootstrapper({ pluginManifestPaths: [manifestPath] });
    const win = makeBrowserWindow();
    const result = await bootstrapper.ensureReady(win);

    // uv python install 3.12 was invoked
    expect(mockedSpawn).toHaveBeenCalledWith(
      expect.any(String),
      ["python", "install", "3.12", "--no-bin", "--no-registry"],
      expect.anything(),
    );

    // uv venv was invoked
    expect(mockedSpawn).toHaveBeenCalledWith(
      expect.any(String),
      ["venv", result.venvPath, "--python", "3.12"],
      expect.anything(),
    );

    // pip sync consumes the lockfile directly.
    expect(mockedSpawn).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(["pip", "sync"]),
      expect.anything(),
    );
    const pipSyncCall = mockedSpawn.mock.calls.find(
      ([, args]) => (args as string[]).includes("pip") && (args as string[]).includes("sync"),
    );
    expect(pipSyncCall).toBeDefined();
    expect(pipSyncCall![1] as string[]).not.toContain("--frozen");
    expectArgsToContainPath(pipSyncCall![1] as string[], lockFilePath);
    expect(pipSyncCall?.[1]?.slice(-2)).toEqual(["--python", result.pythonPath]);

    // result 유효
    expect(result.pythonPath).toBeTruthy();
    expect(result.venvPath).toBeTruthy();
  });

  it.each([false, true])("replaces an existing virtual environment during setup with forceSetup=%s", async (forceSetup) => {
    const runtimeDir = path.join(aveHome(), "runtime");
    const venvDir = path.join(runtimeDir, "venv");
    registryTempRoots.push(venvDir);
    mkdirSync(venvDir);
    writeFileSync(path.join(venvDir, "pyvenv.cfg"), "version_info = 3.12.3\n");
    const lockFilePath = path.join(runtimeDir, "python-requirements.lock");
    setupPythonRuntimeSetupSpawns();
    if (forceSetup) {
      writeFileSync(path.join(venvDir, ".ready"), "{}");
      mockedAccess.mockReset().mockResolvedValue(undefined);
    }

    const bootstrapper = new PythonRuntimeBootstrapper({ lockFilePath, forceSetup });
    await bootstrapper.ensureReady(null);

    expect(mockedSpawn).toHaveBeenCalledWith(
      expect.any(String),
      ["venv", realpathSync(venvDir), "--python", "3.12", "--clear"],
      expect.anything(),
    );
  });

  const runtimeLinkTypes = process.platform === "win32" ? ["dir", "junction"] as const : ["dir"] as const;
  it.for(runtimeLinkTypes)("refuses to clear through a linked runtime ancestor (%s)", async (linkType, context) => {
    if (linkType === "dir" && !canCreateSymlinks("dir")) context.skip("Directory symlink creation requires an unavailable privilege");
    const externalRoot = mkdtempSync(path.join(tmpdir(), "ave-external-python-"));
    registryTempRoots.push(externalRoot);
    const externalVenv = path.join(externalRoot, "venv");
    mkdirSync(externalVenv);
    const marker = path.join(externalVenv, "pyvenv.cfg");
    writeFileSync(marker, "keep");

    const lock = "example==1.0\n";
    const hash = createHash("sha256").update(lock).digest("hex").slice(0, 24);
    const target = resolveUvTarget(process.platform, process.arch);
    const managedRoot = path.join(aveHome(), "runtime", "python-envs");
    mkdirSync(managedRoot, { recursive: true });
    const runtimeLink = path.join(managedRoot, `${target.dir}-py312-${hash}`);
    symlinkSync(externalRoot, runtimeLink, linkType);
    mockedAccess.mockImplementation(async (file) => {
      if (String(file).endsWith(".ready")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    mockedReadFile.mockResolvedValueOnce("{}").mockResolvedValueOnce(lock);
    mockedSpawn.mockImplementation(() => makeSpawnMock());
    try {
      const result = new PythonRuntimeBootstrapper().ensureReadyForPluginManifest(
        path.join(externalRoot, "plugin.json"), null,
      );
      await expect(result).rejects.toThrow(t("be_pythonRuntime.errUnsafeVenvClear"));
      expect(mockedSpawn).not.toHaveBeenCalled();
      expect(readFileSync(marker, "utf8")).toBe("keep");
    } finally {
      unlinkSync(runtimeLink);
    }
  });

  it("refuses to clear a virtual environment under an injected runtime root", async () => {
    const runtimeDir = mkdtempSync(path.join(tmpdir(), "ave-injected-python-"));
    registryTempRoots.push(runtimeDir);
    const venvDir = path.join(runtimeDir, "venv");
    mkdirSync(venvDir);
    writeFileSync(path.join(venvDir, "pyvenv.cfg"), "keep");
    setupPythonRuntimeSetupSpawns();
    const bootstrapper = new PythonRuntimeBootstrapper({
      runtimeDir, lockFilePath: path.join(runtimeDir, "python-requirements.lock"),
    });

    await expect(bootstrapper.ensureReady(null)).rejects.toThrow(t("be_pythonRuntime.errUnsafeVenvClear"));
    expect(mockedSpawn).not.toHaveBeenCalled();
  });

  it.each(["unrelated directory", "linked virtual environment"])("leaves clearing disabled for an existing %s", async (target) => {
    const runtimeDir = mkdtempSync(path.join(tmpdir(), "ave-non-venv-"));
    registryTempRoots.push(runtimeDir);
    const venvDir = path.join(runtimeDir, "venv");
    const dataDir = target === "linked virtual environment" ? path.join(runtimeDir, "external-env") : venvDir;
    mkdirSync(dataDir);
    if (target === "linked virtual environment") {
      writeFileSync(path.join(dataDir, "pyvenv.cfg"), "version_info = 3.12.3\n");
      symlinkSync(dataDir, venvDir, "junction");
    }
    const dataPath = path.join(dataDir, "data.txt");
    writeFileSync(dataPath, "keep");
    mockedAccess
      .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
      .mockResolvedValueOnce(undefined);
    mockedSpawn
      .mockReturnValueOnce(makeSpawnMock())
      .mockReturnValueOnce(makeSpawnFailMock(1, "directory already exists"));

    const bootstrapper = new PythonRuntimeBootstrapper({ runtimeDir });
    await expect(bootstrapper.ensureReady(null)).rejects.toThrow("directory already exists");

    expect(mockedSpawn).toHaveBeenCalledTimes(2);
    expect(mockedSpawn).toHaveBeenLastCalledWith(
      expect.any(String),
      ["venv", venvDir, "--python", "3.12"],
      expect.anything(),
    );
    expect(readFileSync(dataPath, "utf8")).toBe("keep");
  });

  it("Windows cached sync failure retries once with a no-cache copy fallback", async () => {
    boundaryCreatedByBoot();
    const manifestPath = "/installed/local-indexer/plugin.json";
    const originalPlatform = process.platform;
    const originalArch = process.arch;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    Object.defineProperty(process, "arch", { value: "x64", configurable: true });
    mockedAccess
      .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);
    mockedSpawn
      .mockReturnValueOnce(makeSpawnMock("uv 0.13.9\n"))
      .mockReturnValueOnce(makeSpawnMock(""))
      .mockReturnValueOnce(makeSpawnFailMock(1, "cached wheel build failed"))
      .mockReturnValueOnce(makeSpawnMock(""))
      .mockReturnValueOnce(makeSpawnMock("3.12.3\n"));

    try {
      const bootstrapper = new PythonRuntimeBootstrapper({ pluginManifestPaths: [manifestPath] });
      await bootstrapper.ensureReady(makeBrowserWindow());

      const pipSyncCalls = mockedSpawn.mock.calls.filter(
        ([, args]) => (args as string[]).includes("pip") && (args as string[]).includes("sync"),
      );
      expect(pipSyncCalls).toHaveLength(2);
      expect(pipSyncCalls[0][1] as string[]).not.toContain("--no-cache");
      expect(pipSyncCalls[1][1] as string[]).toEqual(expect.arrayContaining([
        "--no-cache",
        "--link-mode",
        "copy",
      ]));

      const firstEnv = (pipSyncCalls[0][2] as { env: NodeJS.ProcessEnv }).env;
      const fallbackEnv = (pipSyncCalls[1][2] as { env: NodeJS.ProcessEnv }).env;
      expect(firstEnv.UV_CACHE_DIR).toBeDefined();
      expect(fallbackEnv.UV_LINK_MODE).toBe("copy");
      expect(fallbackEnv.UV_CACHE_DIR).toBe(firstEnv.UV_CACHE_DIR);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      Object.defineProperty(process, "arch", { value: originalArch, configurable: true });
    }
  });

  it("uv stderr 다운로드 로그를 chunk 단위로 main log에 증폭하지 않는다", async () => {
    const manifestPath = "/installed/local-indexer/plugin.json";
    const stderrChunks = Array.from(
      { length: 25 },
      (_, index) => `Downloading package-${index} (${index + 1}.0MiB)\n`,
    );
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    mockedAccess
      .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);
    mockedSpawn
      .mockReturnValueOnce(makeSpawnMock("uv 0.13.9\n"))
      .mockReturnValueOnce(makeSpawnMock(""))
      .mockReturnValueOnce(makeSpawnMockWithStderr(stderrChunks))
      .mockReturnValueOnce(makeSpawnMock("3.12.3\n"));

    const bootstrapper = new PythonRuntimeBootstrapper({ pluginManifestPaths: [manifestPath] });
    await bootstrapper.ensureReady(makeBrowserWindow());

    const loggedLines = logSpy.mock.calls.map((call) => String(call[0]));
    expect(loggedLines.some((line) => line.includes("[uv stdout]"))).toBe(false);
    expect(loggedLines.some((line) => line.includes("[uv stderr]"))).toBe(false);
    expect(loggedLines.filter((line) => line.includes("uv stderr suppressed; retained tail for failures"))).toHaveLength(1);
  });

  it("plugin.json이 선언한 상대 lockfile 경로를 manifest 디렉토리 기준으로 해석한다", async () => {
    const manifestPath = "/installed/local-indexer/plugin.json";
    const declaredLockFilePath = "/installed/local-indexer/requirements/python.lock";
    mockedReadFile.mockResolvedValueOnce(JSON.stringify({
      python: { managedBy: "ave", requirementsLock: "requirements/python.lock" },
    }));
    setupPythonRuntimeSetupSpawns();

    const bootstrapper = new PythonRuntimeBootstrapper({ pluginManifestPaths: [manifestPath] });
    await bootstrapper.ensureReady(makeBrowserWindow());

    const pipSyncCall = mockedSpawn.mock.calls.find(
      ([, args]) => (args as string[]).includes("pip") && (args as string[]).includes("sync"),
    );
    expect(pipSyncCall).toBeDefined();
    expectArgsToContainPath(pipSyncCall![1] as string[], declaredLockFilePath);
  });

  it("registry discovery uses host-managed Python lockfiles without document-indexer hardcoding", async () => {
    // Use a real canonical registry/plugin directory tree for realpath containment; only file content is mocked.
    const pluginsRoot = mkdtempSync(path.join(tmpdir(), "ave-pyreg-"));
    registryTempRoots.push(pluginsRoot);
    const registryPath = path.join(pluginsRoot, "registry.json");
    const otherDir = path.join(pluginsRoot, "other");
    const indexerDir = path.join(pluginsRoot, "local-indexer");
    mkdirSync(otherDir, { recursive: true });
    mkdirSync(indexerDir, { recursive: true });
    const otherManifest = path.join(otherDir, "plugin.json");
    const indexerManifest = path.join(indexerDir, "plugin.json");
    writeFileSync(otherManifest, "{}", "utf-8");
    writeFileSync(indexerManifest, "{}", "utf-8");
    const otherLock = path.join(otherDir, "python-requirements.lock");
    const indexerLock = path.join(indexerDir, "python-requirements.lock");
    // The registry is read through the verified loader (one synchronous no-follow buffer), so it lives on disk.
    writeFileSync(registryPath, JSON.stringify({
      plugins: [
        { id: "other-python", manifestPath: otherManifest, enabled: true },
        { id: "local-indexer", manifestPath: indexerManifest, enabled: true },
      ],
    }), "utf-8");

    mockedReadFile.mockImplementation(async (filePath) => {
      const p = path.resolve(String(filePath));
      if (p === path.resolve(otherManifest)) {
        return JSON.stringify({
          id: "other-python",
          python: { managedBy: "ave", requirementsLock: "python-requirements.lock" },
          capabilities: ["some-other-python-capability"],
        });
      }
      if (p === path.resolve(indexerManifest)) {
        return JSON.stringify({
          id: "local-indexer",
          python: { managedBy: "ave", requirementsLock: "python-requirements.lock" },
          capabilities: ["document-indexer"],
        });
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    mockedAccess.mockImplementation(async (filePath) => {
      const raw = String(filePath);
      const normalizedPath = normalizePathForAssert(raw);
      if (normalizedPath.includes(".ready")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      if (normalizedPath.endsWith("/uv") || normalizedPath.endsWith("/uv.exe")) return undefined;
      const p = path.resolve(raw);
      if (p === path.resolve(indexerLock)) return undefined;
      if (p === path.resolve(otherLock)) return undefined;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    mockedSpawn
      .mockReturnValueOnce(makeSpawnMock("uv 0.13.9\n"))
      .mockReturnValueOnce(makeSpawnMock(""))
      .mockReturnValueOnce(makeSpawnMock(""))
      .mockReturnValueOnce(makeSpawnMock("3.12.3\n"));

    const bootstrapper = new PythonRuntimeBootstrapper({ registryPath });
    await bootstrapper.ensureReady(makeBrowserWindow());

    const pipSyncCall = mockedSpawn.mock.calls.find(
      ([, args]) => (args as string[]).includes("pip") && (args as string[]).includes("sync"),
    );
    expect(pipSyncCall).toBeDefined();
    expectArgsToContainPath(pipSyncCall![1] as string[], otherLock);
  });

  it("plugin.json이 선언한 절대 lockfile 경로는 거부하고 plugin 디렉토리 기본 lockfile만 사용한다", async () => {
    const manifestPath = "/installed/local-indexer/plugin.json";
    const defaultLockFilePath = "/installed/local-indexer/python-requirements.lock";
    mockedReadFile.mockResolvedValueOnce(JSON.stringify({
      python: { requirementsLock: "/outside/python.lock" },
    }));
    setupPythonRuntimeSetupSpawns();

    const bootstrapper = new PythonRuntimeBootstrapper({ pluginManifestPaths: [manifestPath] });
    await bootstrapper.ensureReady(makeBrowserWindow());

    const pipSyncCall = mockedSpawn.mock.calls.find(
      ([, args]) => (args as string[]).includes("pip") && (args as string[]).includes("sync"),
    );
    expect(pipSyncCall).toBeDefined();
    expectArgsToContainPath(pipSyncCall![1] as string[], defaultLockFilePath);
    expectArgsNotToContainPath(pipSyncCall![1] as string[], "/outside/python.lock");
  });

  it("first-session plugin install can prepare runtime from the newly installed manifest", async () => {
    const manifestPath = "/installed/local-indexer/plugin.json";
    const declaredLockFilePath = "/installed/local-indexer/requirements/python.lock";
    mockedReadFile.mockImplementation(async (filePath) => {
      if (String(filePath) === declaredLockFilePath) return "pymupdf==1.26.0\n";
      return JSON.stringify({
        python: { requirementsLock: "requirements/python.lock" },
      });
    });
    mockedAccess.mockImplementation(async (filePath) => {
      const normalized = normalizePathForAssert(String(filePath));
      if (normalized === normalizePathForAssert(declaredLockFilePath)) return undefined;
      if (normalized.includes(".ready")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return undefined;
    });
    mockedSpawn
      .mockReturnValueOnce(makeSpawnMock("uv 0.13.9\n"))
      .mockReturnValueOnce(makeSpawnMock(""))
      .mockReturnValueOnce(makeSpawnMock(""))
      .mockReturnValueOnce(makeSpawnMock("3.12.3\n"));

    const bootstrapper = new PythonRuntimeBootstrapper();
    const result = await bootstrapper.ensureReadyForPluginManifest(manifestPath, makeBrowserWindow());

    expect(result?.pythonPath).toBeTruthy();
    expect(normalizePathForAssert(result!.venvPath)).toContain("/python-envs/");
    const pipSyncCall = mockedSpawn.mock.calls.find(
      ([, args]) => (args as string[]).includes("pip") && (args as string[]).includes("sync"),
    );
    expect(pipSyncCall).toBeDefined();
    expectArgsToContainPath(pipSyncCall![1] as string[], declaredLockFilePath);
  });

  it("deduplicates concurrent setup for plugins with the same lockfile content", async () => {
    const manifestA = "/installed/a/plugin.json";
    const manifestB = "/installed/b/plugin.json";
    const lockA = "/installed/a/python-requirements.lock";
    const lockB = "/installed/b/python-requirements.lock";
    mockedReadFile.mockImplementation(async (filePath) => {
      const p = normalizePathForAssert(String(filePath));
      if (p === normalizePathForAssert(manifestA) || p === normalizePathForAssert(manifestB)) {
        return JSON.stringify({ python: { managedBy: "ave" } });
      }
      if (p === normalizePathForAssert(lockA) || p === normalizePathForAssert(lockB)) {
        return "shared-package==1.0.0\n";
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    mockedAccess.mockImplementation(async (filePath) => {
      const p = normalizePathForAssert(String(filePath));
      if (p.includes(".ready")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return undefined;
    });
    mockedSpawn.mockImplementation(() => makeSpawnMock("3.12.3\n"));

    const bootstrapper = new PythonRuntimeBootstrapper();
    const [runtimeA, runtimeB] = await Promise.all([
      bootstrapper.ensureReadyForPluginManifest(manifestA, makeBrowserWindow()),
      bootstrapper.ensureReadyForPluginManifest(manifestB, makeBrowserWindow()),
    ]);

    expect(runtimeA?.venvPath).toBe(runtimeB?.venvPath);
    expect(mockedSpawn).toHaveBeenCalledTimes(4);
    const pipSyncCalls = mockedSpawn.mock.calls.filter(
      ([, args]) => (args as string[]).includes("pip") && (args as string[]).includes("sync"),
    );
    expect(pipSyncCalls).toHaveLength(1);
  });

  it("keeps concurrent setup separate for different lockfile content", async () => {
    const manifestA = "/installed/a/plugin.json";
    const manifestB = "/installed/b/plugin.json";
    const lockA = "/installed/a/python-requirements.lock";
    const lockB = "/installed/b/python-requirements.lock";
    mockedReadFile.mockImplementation(async (filePath) => {
      const p = normalizePathForAssert(String(filePath));
      if (p === normalizePathForAssert(manifestA) || p === normalizePathForAssert(manifestB)) {
        return JSON.stringify({ python: { managedBy: "ave" } });
      }
      if (p === normalizePathForAssert(lockA)) return "package-a==1.0.0\n";
      if (p === normalizePathForAssert(lockB)) return "package-b==1.0.0\n";
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    mockedAccess.mockImplementation(async (filePath) => {
      const p = normalizePathForAssert(String(filePath));
      if (p.includes(".ready")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return undefined;
    });
    mockedSpawn.mockImplementation(() => makeSpawnMock("3.12.3\n"));

    const bootstrapper = new PythonRuntimeBootstrapper();
    const [runtimeA, runtimeB] = await Promise.all([
      bootstrapper.ensureReadyForPluginManifest(manifestA, makeBrowserWindow()),
      bootstrapper.ensureReadyForPluginManifest(manifestB, makeBrowserWindow()),
    ]);

    expect(runtimeA?.venvPath).toBeTruthy();
    expect(runtimeB?.venvPath).toBeTruthy();
    expect(runtimeA?.venvPath).not.toBe(runtimeB?.venvPath);
    expect(mockedSpawn).toHaveBeenCalledTimes(8);
    const pipSyncCalls = mockedSpawn.mock.calls.filter(
      ([, args]) => (args as string[]).includes("pip") && (args as string[]).includes("sync"),
    );
    expect(pipSyncCalls).toHaveLength(2);
  });

  it("packaged host에서는 gzip uv archive를 사용자 런타임 캐시에 materialize한다", async () => {
    const resourcesPath = mkdtempSync(path.join(tmpdir(), "ave-packaged-resources-"));
    const uvRuntimeDir = mkdtempSync(path.join(tmpdir(), "ave-uv-runtime-"));
    const manifestRoot = mkdtempSync(path.join(tmpdir(), "ave-python-plugin-"));
    const manifestPath = path.join(manifestRoot, "plugin.json");
    const lockFilePath = path.join(manifestRoot, "python-requirements.lock");
    const packagedUvDir = path.join(resourcesPath, "uv", "linux-arm64");
    const uvSha = "f0c6469da6ce77395335e1dd05f3d03411b1a674c17332769d301275b5496f12";
    const expectedUvBin = path.join(uvRuntimeDir, "linux-arm64", uvSha, "uv");

    mkdirSync(packagedUvDir, { recursive: true });
    writeFileSync(path.join(packagedUvDir, "uv.gz"), gzipSync(Buffer.from("uv-bin")));
    writeFileSync(path.join(packagedUvDir, "uv.meta.json"), JSON.stringify({ binarySha256: uvSha }));
    writeFileSync(manifestPath, JSON.stringify({ python: { managedBy: "ave" } }));
    writeFileSync(lockFilePath, "");

    const originalPlatform = process.platform;
    const originalArch = process.arch;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    Object.defineProperty(process, "arch", { value: "arm64", configurable: true });
    configurePackagedHostResources(resourcesPath);

    mockedReadFile.mockResolvedValue(JSON.stringify({ python: { managedBy: "ave" } }));
    mockedAccess.mockImplementation(async (filePath) => {
      const normalizedPath = normalizePathForAssert(String(filePath));
      if (normalizedPath.includes(".ready")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      if (normalizePathForAssert(String(filePath)) === normalizePathForAssert(expectedUvBin)) return undefined;
      if (normalizePathForAssert(String(filePath)) === normalizePathForAssert(lockFilePath)) return undefined;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    mockedSpawn
      .mockReturnValueOnce(makeSpawnMock("uv 0.13.9\n"))
      .mockReturnValueOnce(makeSpawnMock(""))
      .mockReturnValueOnce(makeSpawnMock(""))
      .mockReturnValueOnce(makeSpawnMock("3.12.3\n"));

    try {
      const bootstrapper = new PythonRuntimeBootstrapper({
        pluginManifestPaths: [manifestPath],
        uvRuntimeDir,
      });
      await bootstrapper.ensureReady(makeBrowserWindow());

      expect(existsSync(expectedUvBin)).toBe(true);
      expect(readFileSync(expectedUvBin, "utf8")).toBe("uv-bin");
      expect(mockedSpawn.mock.calls[0]?.[0]).toBe(expectedUvBin);
      const pipSyncCall = mockedSpawn.mock.calls.find(
        ([, args]) => (args as string[]).includes("pip") && (args as string[]).includes("sync"),
      );
      expect(pipSyncCall).toBeDefined();
      expectArgsToContainPath(pipSyncCall![1] as string[], lockFilePath);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      Object.defineProperty(process, "arch", { value: originalArch, configurable: true });
      await cleanupTmpDir(resourcesPath);
      await cleanupTmpDir(uvRuntimeDir);
      await cleanupTmpDir(manifestRoot);
    }
  });

  it("packaged host에서 .ready sentinel이 있으면 uv materialize 없이 resolve한다", async () => {
    const resourcesPath = mkdtempSync(path.join(tmpdir(), "ave-packaged-ready-resources-"));
    const uvRuntimeDir = mkdtempSync(path.join(tmpdir(), "ave-packaged-ready-uv-"));
    const targetDirName = `${process.platform}-${process.arch}`;
    const binName = process.platform === "win32" ? "uv.exe" : "uv";
    const packagedUvDir = path.join(resourcesPath, "uv", targetDirName);
    const uvSha = "4561e9cbacc2878e64dbdcc60796818bd3c026eb1c1097467fe09730284bb170";
    const expectedUvBin = path.join(uvRuntimeDir, targetDirName, uvSha, binName);

    mkdirSync(packagedUvDir, { recursive: true });
    writeFileSync(path.join(packagedUvDir, `${binName}.gz`), gzipSync(Buffer.from("ready-uv-bin")));
    writeFileSync(path.join(packagedUvDir, "uv.meta.json"), JSON.stringify({ binarySha256: uvSha }));

    configurePackagedHostResources(resourcesPath);
    mockedAccess.mockResolvedValue(undefined);

    try {
      const bootstrapper = new PythonRuntimeBootstrapper({ uvRuntimeDir });
      await bootstrapper.ensureReady(makeBrowserWindow());

      expect(existsSync(expectedUvBin)).toBe(false);
      expect(mockedSpawn).not.toHaveBeenCalled();
    } finally {
      await cleanupTmpDir(resourcesPath);
      await cleanupTmpDir(uvRuntimeDir);
    }
  });

  it("packaged uv archive SHA가 metadata와 다르면 실행하지 않는다", async () => {
    const resourcesPath = mkdtempSync(path.join(tmpdir(), "ave-packaged-bad-sha-resources-"));
    const uvRuntimeDir = mkdtempSync(path.join(tmpdir(), "ave-packaged-bad-sha-uv-"));
    const targetDirName = `${process.platform}-${process.arch}`;
    const binName = process.platform === "win32" ? "uv.exe" : "uv";
    const packagedUvDir = path.join(resourcesPath, "uv", targetDirName);

    mkdirSync(packagedUvDir, { recursive: true });
    writeFileSync(path.join(packagedUvDir, `${binName}.gz`), gzipSync(Buffer.from("ready-uv-bin")));
    writeFileSync(path.join(packagedUvDir, "uv.meta.json"), JSON.stringify({
      binarySha256: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    }));

    configurePackagedHostResources(resourcesPath);
    mockedAccess.mockResolvedValue(undefined);

    try {
      const bootstrapper = new PythonRuntimeBootstrapper({ uvRuntimeDir, forceSetup: true });
      await expect(bootstrapper.ensureReady(makeBrowserWindow())).rejects.toThrow(/SHA mismatch/);
      expect(mockedSpawn).not.toHaveBeenCalled();
    } finally {
      await cleanupTmpDir(resourcesPath);
      await cleanupTmpDir(uvRuntimeDir);
    }
  });

  it("packaged uv 캐시 파일 SHA가 다르면 archive에서 다시 materialize한다", async () => {
    const resourcesPath = mkdtempSync(path.join(tmpdir(), "ave-packaged-cache-sha-resources-"));
    const uvRuntimeDir = mkdtempSync(path.join(tmpdir(), "ave-packaged-cache-sha-uv-"));
    const pluginRoot = mkdtempSync(path.join(tmpdir(), "ave-packaged-cache-sha-plugin-"));
    const targetDirName = `${process.platform}-${process.arch}`;
    const binName = process.platform === "win32" ? "uv.exe" : "uv";
    const packagedUvDir = path.join(resourcesPath, "uv", targetDirName);
    const uvSha = "4561e9cbacc2878e64dbdcc60796818bd3c026eb1c1097467fe09730284bb170";
    const expectedUvBin = path.join(uvRuntimeDir, targetDirName, uvSha, binName);

    mkdirSync(packagedUvDir, { recursive: true });
    mkdirSync(path.dirname(expectedUvBin), { recursive: true });
    writeFileSync(path.join(packagedUvDir, `${binName}.gz`), gzipSync(Buffer.from("ready-uv-bin")));
    writeFileSync(path.join(packagedUvDir, "uv.meta.json"), JSON.stringify({ binarySha256: uvSha }));
    writeFileSync(expectedUvBin, "stale-uv-bin");
    writeFileSync(path.join(pluginRoot, "python-requirements.lock"), "");

    configurePackagedHostResources(resourcesPath);
    mockedAccess.mockResolvedValue(undefined);
    mockedSpawn
      .mockReturnValueOnce(makeSpawnMock("uv 0.13.9\n"))
      .mockReturnValueOnce(makeSpawnMock(""))
      .mockReturnValueOnce(makeSpawnMock(""))
      .mockReturnValueOnce(makeSpawnMock("3.12.3\n"));

    try {
      const bootstrapper = new PythonRuntimeBootstrapper({
        pluginRoots: [pluginRoot],
        uvRuntimeDir,
        forceSetup: true,
      });
      await bootstrapper.ensureReady(makeBrowserWindow());

      expect(readFileSync(expectedUvBin, "utf8")).toBe("ready-uv-bin");
      expect(mockedSpawn.mock.calls[0]?.[0]).toBe(expectedUvBin);
    } finally {
      await cleanupTmpDir(resourcesPath);
      await cleanupTmpDir(uvRuntimeDir);
      await cleanupTmpDir(pluginRoot);
    }
  });

  // Keep the uv cache beside the venv so hardlinks do not cross volumes.

  describe("issue #713 — uv cache cross-volume hardlink fix", () => {
    function uvSpawnEnvs(): NodeJS.ProcessEnv[] {
      return mockedSpawn.mock.calls
        .filter(([bin]) => {
          const s = String(bin);
          return s.endsWith("uv") || s.endsWith("uv.exe");
        })
        .map(([, , opts]) => (opts as SpawnOptionsWithoutStdio).env ?? {});
    }

    it("기본적으로 UV_CACHE_DIR을 Ave runtime uv-cache 로 설정한다", async () => {
      delete process.env.UV_CACHE_DIR;
      delete process.env.UV_LINK_MODE;
      setupPythonRuntimeSetupSpawns();

      const bootstrapper = new PythonRuntimeBootstrapper({
        pluginManifestPaths: ["/installed/local-indexer/plugin.json"],
      });
      await bootstrapper.ensureReady(makeBrowserWindow());

      const envs = uvSpawnEnvs();
      expect(envs.length).toBeGreaterThan(0);
      for (const env of envs) {
        expect(env.UV_CACHE_DIR).toBeDefined();
        expect(normalizePathForAssert(String(env.UV_CACHE_DIR))).toBe(expectedRuntimePath("uv-cache"));
      }
    });

    it("사용자가 설정한 UV_CACHE_DIR / UV_LINK_MODE 가 spawn env 로 전파된다", async () => {
      const userCache = path.join(tmpdir(), "ave-test-uv-user-cache");
      process.env.UV_CACHE_DIR = userCache;
      process.env.UV_LINK_MODE = "copy";
      try {
        setupPythonRuntimeSetupSpawns();

        const bootstrapper = new PythonRuntimeBootstrapper({
          pluginManifestPaths: ["/installed/local-indexer/plugin.json"],
        });
        await bootstrapper.ensureReady(makeBrowserWindow());

        const envs = uvSpawnEnvs();
        expect(envs.length).toBeGreaterThan(0);
        for (const env of envs) {
          expect(env.UV_CACHE_DIR).toBe(userCache);
          expect(env.UV_LINK_MODE).toBe("copy");
        }
      } finally {
        delete process.env.UV_CACHE_DIR;
        delete process.env.UV_LINK_MODE;
      }
    });

    it("ensureDirs() 가 UV_CACHE_DIR 경로를 0o700 권한으로 mkdir 한다", async () => {
      delete process.env.UV_CACHE_DIR;
      setupPythonRuntimeSetupSpawns();

      const mkdirCalls: Array<{ path: string; mode: number | undefined }> = [];
      vi.mocked(fsMock.mkdir).mockImplementation(async (target, opts) => {
        const optsObj = (opts as { mode?: number } | undefined) ?? {};
        mkdirCalls.push({ path: String(target), mode: optsObj.mode });
        return undefined;
      });

      try {
        const bootstrapper = new PythonRuntimeBootstrapper({
          pluginManifestPaths: ["/installed/local-indexer/plugin.json"],
        });
        await bootstrapper.ensureReady(makeBrowserWindow());

        const cacheCall = mkdirCalls.find((c) => normalizePathForAssert(c.path) === expectedRuntimePath("uv-cache"));
        expect(cacheCall).toBeDefined();
        expect(cacheCall!.mode).toBe(0o700);
        // AVE_HOME/<feature>/ 룰: 모든 runtime 하위 디렉토리는 0o700.
        const runtimeRoot = `${expectedRuntimePath()}/`;
        const aveRuntimeMkdirs = mkdirCalls.filter((c) => normalizePathForAssert(c.path).startsWith(runtimeRoot));
        for (const call of aveRuntimeMkdirs) {
          expect(call.mode).toBe(0o700);
        }
      } finally {
        vi.mocked(fsMock.mkdir).mockResolvedValue(undefined);
      }
    });
  });

  it("uv spawn이 non-zero exit code를 반환하면 throws한다", async () => {
    mockedAccess
      .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" })) // sentinel 없음
      .mockResolvedValueOnce(undefined); // uv binary 존재

    // uv python install이 exit 1로 실패
    mockedSpawn.mockReturnValueOnce(makeSpawnFailMock(1, "network error"));

    const bootstrapper = new PythonRuntimeBootstrapper();
    const win = makeBrowserWindow();

    await expect(bootstrapper.ensureReady(win)).rejects.toThrow();
  });

  it("reports a rebuild-needed error and writes no ready sentinel when an empty runtime cannot be rebuilt offline", async () => {
    mockedAccess
      .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" })) // no ready sentinel: the runtime folder was reset
      .mockResolvedValueOnce(undefined); // uv binary materialized from the app bundle
    mockedSpawn.mockReturnValueOnce(makeSpawnFailMock(2, "error: Failed to fetch: https://releases.astral.sh/github/python-build-standalone"));
    const writes = vi.mocked(fsMock.writeFile).mock.calls.length;

    const failure = await new PythonRuntimeBootstrapper().ensureReady(makeBrowserWindow()).then(() => undefined, (error: Error) => error);

    const [headline] = t("be_pythonRuntime.errRebuildNeeded", { message: "" }).split("\n");
    expect(failure?.message.startsWith(headline!)).toBe(true);
    expect(failure?.message).toContain("Failed to fetch");
    expect(mockedSpawn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fsMock.writeFile).mock.calls.slice(writes).map(([target]) => String(target)).filter((target) => target.endsWith(".ready"))).toEqual([]);
  });

  it("keeps a non-download setup failure's own message instead of the network rebuild headline", async () => {
    mockedAccess
      .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" })) // no ready sentinel
      .mockResolvedValueOnce(undefined); // uv binary present
    mockedSpawn
      .mockReturnValueOnce(makeSpawnMock("uv 0.13.9\n")) // python install
      .mockReturnValueOnce(makeSpawnFailMock(1, "venv creation failed")); // uv venv: no download involved
    const failure = await new PythonRuntimeBootstrapper().ensureReady(makeBrowserWindow()).then(() => undefined, (error: Error) => error);
    expect(failure?.message).toContain("venv creation failed");
    expect(failure?.message).not.toContain(t("be_pythonRuntime.errRebuildNeeded", { message: "" }).split("\n")[0]!);
  });

  it("on Windows refuses to recreate a missing runtime boundary and asks for a restart", async () => {
    const home = process.env.AVE_HOME!;
    rmSync(path.join(home, "runtime"), { recursive: true, force: true });
    // The simulated drive's entries do not inherit; give them the inheriting owner-only entry a protected home root carries, so
    // the guard reaches the boundary check this case is about rather than the unprotected-home refusal.
    const simulated = pathFacts.readWindowsDacls;
    vi.spyOn(pathFacts, "readWindowsDacls").mockImplementation((paths, options) => simulated(paths, options).map((row) =>
      row.dacl ? { ...row, dacl: { ...row.dacl, aces: row.dacl.aces.map((ace) => ({ ...ace, flags: 3 })) } } : row));
    const originalPlatform = process.platform;
    const originalArch = process.arch;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    Object.defineProperty(process, "arch", { value: "x64", configurable: true });
    mockedAccess.mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    try {
      // A temporary directory alias would fail the simulated home check before the missing boundary.
      if (originalPlatform !== "win32") process.env.AVE_HOME = realpathSync(home);
      const failure = await new PythonRuntimeBootstrapper().ensureReady(makeBrowserWindow()).then(() => undefined, (error: Error) => error);
      // Its own message: restarting recreates the boundary, so this is not the network rebuild headline.
      expect(failure?.message).toMatch(/missing, a link, or not protected; restart Ave to recreate it/);
      expect(failure?.message).not.toContain(t("be_pythonRuntime.errRebuildNeeded", { message: "" }).split("\n")[0]!);
      expect(vi.mocked(fsMock.mkdir)).not.toHaveBeenCalled();
      expect(mockedSpawn).not.toHaveBeenCalled();
    } finally {
      process.env.AVE_HOME = home;
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      Object.defineProperty(process, "arch", { value: originalArch, configurable: true });
    }
  });

  it("두 번째 ensureReady 호출은 .ready sentinel을 확인하고 즉시 resolve한다", async () => {
    // 두 번 모두 sentinel 존재
    mockedAccess.mockResolvedValue(undefined);

    const bootstrapper = new PythonRuntimeBootstrapper();
    const win = makeBrowserWindow();

    const r1 = await bootstrapper.ensureReady(win);
    const r2 = await bootstrapper.ensureReady(win);

    // spawn 호출 없음
    expect(mockedSpawn).not.toHaveBeenCalled();
    // 두 결과 동일
    expect(r1.pythonPath).toBe(r2.pythonPath);
    expect(r1.venvPath).toBe(r2.venvPath);
  });

  describe("플랫폼별 uv binary path 결정", () => {
    const cases: Array<[string, string, string]> = [
      ["darwin", "arm64", "darwin-arm64"],
      ["win32", "x64", "win32-x64"],
      ["linux", "x64", "linux-x64"],
      ["linux", "arm64", "linux-arm64"],
    ];

    for (const [platform, arch, expectedDir] of cases) {
      it(`${platform}/${arch} → resources/uv/${expectedDir}/uv[.exe]`, async () => {
        if (platform === "win32") boundaryCreatedByBoot();
        mockedAccess
          .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
          .mockResolvedValueOnce(undefined);
        mockedSpawn.mockReturnValueOnce(makeSpawnFailMock(1, "stop after uv path assertion"));

        const originalPlatform = process.platform;
        const originalArch = process.arch;

        Object.defineProperty(process, "platform", { value: platform, configurable: true });
        Object.defineProperty(process, "arch", { value: arch, configurable: true });

        try {
          const bootstrapper = new PythonRuntimeBootstrapper();
          const win = makeBrowserWindow();

          await expect(bootstrapper.ensureReady(win)).rejects.toThrow();
          const uvPath = String(mockedSpawn.mock.calls[0]?.[0] ?? "");
          expect(normalizePathForAssert(uvPath)).toContain(
            normalizePathForAssert(`/resources/uv/${expectedDir}/${platform === "win32" ? "uv.exe" : "uv"}`),
          );
        } finally {
          Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
          Object.defineProperty(process, "arch", { value: originalArch, configurable: true });
        }
      });
    }

    it("지원하지 않는 플랫폼/arch에서는 ensureReady가 throw한다", async () => {
      mockedAccess
        .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" })) // sentinel 없음
        .mockResolvedValueOnce(undefined); // uv binary exists (but wrong platform)

      const originalPlatform = process.platform;
      const originalArch = process.arch;

      Object.defineProperty(process, "platform", { value: "freebsd", configurable: true });
      Object.defineProperty(process, "arch", { value: "x64", configurable: true });

      try {
        const bootstrapper = new PythonRuntimeBootstrapper();
        const win = makeBrowserWindow();
        await expect(bootstrapper.ensureReady(win)).rejects.toThrow();
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
        Object.defineProperty(process, "arch", { value: originalArch, configurable: true });
      }
    });

    it("macOS Intel은 .ready sentinel이 있어도 지원하지 않는다", async () => {
      mockedAccess.mockResolvedValue(undefined);

      const originalPlatform = process.platform;
      const originalArch = process.arch;

      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      Object.defineProperty(process, "arch", { value: "x64", configurable: true });

      try {
        const bootstrapper = new PythonRuntimeBootstrapper();
        const win = makeBrowserWindow();
        await expect(bootstrapper.ensureReady(win)).rejects.toThrow(
          "지원하지 않는 플랫폼/아키텍처: darwin/x64",
        );
        expect(mockedSpawn).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
        Object.defineProperty(process, "arch", { value: originalArch, configurable: true });
      }
    });

    it("macOS Intel은 지원하지 않는다", async () => {
      mockedAccess
        .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
        .mockResolvedValueOnce(undefined);

      const originalPlatform = process.platform;
      const originalArch = process.arch;

      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      Object.defineProperty(process, "arch", { value: "x64", configurable: true });

      try {
        const bootstrapper = new PythonRuntimeBootstrapper();
        const win = makeBrowserWindow();
        await expect(bootstrapper.ensureReady(win)).rejects.toThrow(
          "지원하지 않는 플랫폼/아키텍처: darwin/x64",
        );
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
        Object.defineProperty(process, "arch", { value: originalArch, configurable: true });
      }
    });
  });

  describe("issue #717 — runtime file permission hardening (0o600)", () => {
    it("writeSentinel은 mode: 0o600으로 writeFile을 호출한다", async () => {
      setupPythonRuntimeSetupSpawns();

      const writeFileCalls: Array<{ path: string; opts: unknown }> = [];
      vi.mocked(fsMock.writeFile).mockImplementation(async (target, _data, opts) => {
        writeFileCalls.push({ path: String(target), opts });
        return undefined;
      });

      try {
        const bootstrapper = new PythonRuntimeBootstrapper({
          pluginManifestPaths: ["/installed/local-indexer/plugin.json"],
        });
        await bootstrapper.ensureReady(makeBrowserWindow());

        const sentinelCall = writeFileCalls.find((c) => normalizePathForAssert(c.path).endsWith("/venv/.ready"));
        expect(sentinelCall).toBeDefined();
        expect((sentinelCall!.opts as { mode?: number }).mode).toBe(0o600);
      } finally {
        vi.mocked(fsMock.writeFile).mockResolvedValue(undefined);
      }
    });

    it("log()는 mode: 0o600으로 appendFile을 호출한다", async () => {
      setupPythonRuntimeSetupSpawns();

      const appendFileCalls: Array<{ path: string; opts: unknown }> = [];
      vi.mocked(fsMock.appendFile).mockImplementation(async (target, _data, opts) => {
        appendFileCalls.push({ path: String(target), opts });
        return undefined;
      });

      try {
        const bootstrapper = new PythonRuntimeBootstrapper({
          pluginManifestPaths: ["/installed/local-indexer/plugin.json"],
        });
        await bootstrapper.ensureReady(makeBrowserWindow());

        const logCalls = appendFileCalls.filter((c) =>
          normalizePathForAssert(c.path).endsWith("/runtime/logs/setup.log"),
        );
        expect(logCalls.length).toBeGreaterThan(0);
        for (const call of logCalls) {
          expect((call.opts as { mode?: number }).mode).toBe(0o600);
        }
      } finally {
        vi.mocked(fsMock.appendFile).mockResolvedValue(undefined);
      }
    });

    it("materializePackagedUvBinary 실제 파일시스템: 바이너리 mode가 non-Windows에서 0o700(owner-exec)이다", async () => {
      // Skip on Windows — NTFS does not honour Unix mode bits.
      if (process.platform === "win32") return;

      const resourcesPath = mkdtempSync(path.join(tmpdir(), "ave-perm717-resources-"));
      const uvRuntimeDir = mkdtempSync(path.join(tmpdir(), "ave-perm717-uv-"));
      const manifestRoot = mkdtempSync(path.join(tmpdir(), "ave-perm717-plugin-"));
      const manifestPath = path.join(manifestRoot, "plugin.json");
      const lockFilePath = path.join(manifestRoot, "python-requirements.lock");
      const packagedUvDir = path.join(resourcesPath, "uv", `${process.platform}-${process.arch}`);
      const binName = "uv";
      const uvSha = "3105dd1dda985da51e5ea5001f835e2a7bd675ac145aa8779201c8737d72073b";
      const expectedUvBin = path.join(uvRuntimeDir, `${process.platform}-${process.arch}`, uvSha, binName);

      mkdirSync(packagedUvDir, { recursive: true });
      writeFileSync(path.join(packagedUvDir, "uv.gz"), gzipSync(Buffer.from("uv-bin-content")));
      writeFileSync(path.join(packagedUvDir, "uv.meta.json"), JSON.stringify({ binarySha256: uvSha }));
      writeFileSync(manifestPath, JSON.stringify({ python: { managedBy: "ave" } }));
      writeFileSync(lockFilePath, "");

      configurePackagedHostResources(resourcesPath);

      mockedReadFile.mockResolvedValue(JSON.stringify({ python: { managedBy: "ave" } }));
      mockedAccess.mockImplementation(async (filePath) => {
        const p = normalizePathForAssert(String(filePath));
        if (p.includes(".ready")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        if (normalizePathForAssert(String(filePath)) === normalizePathForAssert(expectedUvBin)) return undefined;
        if (normalizePathForAssert(String(filePath)) === normalizePathForAssert(lockFilePath)) return undefined;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });
      mockedSpawn
        .mockReturnValueOnce(makeSpawnMock("uv 0.13.9\n"))
        .mockReturnValueOnce(makeSpawnMock(""))
        .mockReturnValueOnce(makeSpawnMock(""))
        .mockReturnValueOnce(makeSpawnMock("3.12.3\n"));

      try {
        const bootstrapper = new PythonRuntimeBootstrapper({
          pluginManifestPaths: [manifestPath],
          uvRuntimeDir,
        });
        await bootstrapper.ensureReady(makeBrowserWindow());

        // Binary was materialized by writeFileSync + chmodSync (real FS, not mocked).
        expect(existsSync(expectedUvBin)).toBe(true);
        const stat = require("node:fs").statSync(expectedUvBin);
        // Mode bits: 0o700 = owner rwx only (no group/world read or execute). statSync.mode includes file type bits (0o100000 for regular file).
        const permBits = stat.mode & 0o777;
        expect(permBits).toBe(0o700);
      } finally {
        await cleanupTmpDir(resourcesPath);
        await cleanupTmpDir(uvRuntimeDir);
        await cleanupTmpDir(manifestRoot);
      }
    });

    it("repairLegacyFileModes chmods existing .ready and setup.log to 0o600 on every boot", async () => {
      // Pre-fix #717 follow-up: existing files created with default umask 0o644 stayed world-readable forever because mode-on-write only applies to NEW files.
      // The boot-time chmod sweep migrates them.
      const chmodCalls: Array<{ target: string; mode: number }> = [];
      vi.mocked(fsMock.chmod).mockImplementation(async (target, mode) => {
        chmodCalls.push({ target: String(target), mode: Number(mode) });
      });
      mockedAccess.mockResolvedValue(undefined); // sentinel exists — skip setup
      mockedSpawn.mockReturnValue(makeSpawnMock(""));

      const bootstrapper = new PythonRuntimeBootstrapper();
      await bootstrapper.ensureReady(makeBrowserWindow());

      // On non-Windows, sweep should have called chmod for both targets with mode 0o600. Skip assertion entirely on Windows where the production code
      // early-returns from repairLegacyFileModes.
      if (process.platform !== "win32") {
        const sentinelChmod = chmodCalls.find((c) => c.target.includes(".ready"));
        const logChmod = chmodCalls.find((c) => c.target.includes("setup.log"));
        expect(sentinelChmod).toBeDefined();
        expect(sentinelChmod?.mode).toBe(0o600);
        expect(logChmod).toBeDefined();
        expect(logChmod?.mode).toBe(0o600);
      } else {
        expect(chmodCalls.length).toBe(0);
      }
    });

    it("repairLegacyFileModes silently skips ENOENT (first install — file not yet created)", async () => {
      if (process.platform === "win32") return;
      vi.mocked(fsMock.chmod).mockRejectedValue(
        Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
      );
      mockedAccess.mockResolvedValue(undefined);
      mockedSpawn.mockReturnValue(makeSpawnMock(""));

      const bootstrapper = new PythonRuntimeBootstrapper();
      // Should NOT throw — ENOENT is expected on first install.
      await expect(bootstrapper.ensureReady(makeBrowserWindow())).resolves.toBeDefined();
    });

    it("repairLegacyFileModes also chmods runtime parent dirs to 0o700 (Round 3 — directory mode migration)", async () => {
      // Pre-Round-3: directories created by older installs at default 0o755 were world-traversable (directory listing only, no content). The sweep now
      // tightens AVE_RUNTIME_DIR / VENV_DIR / LOGS_DIR / UV_CACHE_DIR_PATH to 0o700 alongside the file targets.
      if (process.platform === "win32") return;
      const chmodCalls: Array<{ target: string; mode: number }> = [];
      vi.mocked(fsMock.chmod).mockImplementation(async (target, mode) => {
        chmodCalls.push({ target: String(target), mode: Number(mode) });
      });
      mockedAccess.mockResolvedValue(undefined);
      mockedSpawn.mockReturnValue(makeSpawnMock(""));

      const bootstrapper = new PythonRuntimeBootstrapper();
      await bootstrapper.ensureReady(makeBrowserWindow());

      const dirChmod = (suffix: string) =>
        chmodCalls.find((c) => c.target.endsWith(suffix) && c.mode === 0o700);
      expect(dirChmod("/runtime")).toBeDefined();
      expect(dirChmod("/runtime/venv")).toBeDefined();
      expect(dirChmod("/runtime/logs")).toBeDefined();
      expect(dirChmod("/runtime/uv-cache")).toBeDefined();
    });

    it("repairLegacyUvBinaries chmods all uv binaries under uvRuntimeDir to 0o700", async () => {
      // Pre-Round-3: legacy materialized uv binaries lived at 0o755 (world-read+exec). The sha-keyed path layout `<uvRuntimeDir>/<arch>/<sha>/uv` is
      // enumerated and each chmod'd to 0o700.
      if (process.platform === "win32") return;
      const chmodCalls: Array<{ target: string; mode: number }> = [];
      vi.mocked(fsMock.chmod).mockImplementation(async (target, mode) => {
        chmodCalls.push({ target: String(target), mode: Number(mode) });
      });
      // Narrow readdir’s overloaded mock through unknown to retain type checking.
      vi.mocked(fsMock.readdir).mockImplementation((async (dirPath: string) => {
        const p = String(dirPath);
        if (p.endsWith("/runtime/uv")) return ["linux-arm64", "linux-x64"];
        if (p.endsWith("linux-arm64")) return ["sha-aaa"];
        if (p.endsWith("linux-x64")) return ["sha-bbb"];
        return [];
      }) as unknown as typeof fsMock.readdir);
      mockedAccess.mockResolvedValue(undefined);
      mockedSpawn.mockReturnValue(makeSpawnMock(""));

      const bootstrapper = new PythonRuntimeBootstrapper();
      await bootstrapper.ensureReady(makeBrowserWindow());

      const uvChmod = (suffix: string) =>
        chmodCalls.find((c) => c.target.endsWith(suffix) && c.mode === 0o700);
      expect(uvChmod("/runtime/uv/linux-arm64/sha-aaa/uv")).toBeDefined();
      expect(uvChmod("/runtime/uv/linux-x64/sha-bbb/uv")).toBeDefined();
    });

    it("repairLegacyUvBinaries returns silently when uvRuntimeDir does not exist", async () => {
      // Pre-first-install: no uv binaries yet. ENOENT on top-level readdir returns without logging.
      if (process.platform === "win32") return;
      vi.mocked(fsMock.readdir).mockRejectedValue(
        Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
      );
      mockedAccess.mockResolvedValue(undefined);
      mockedSpawn.mockReturnValue(makeSpawnMock(""));

      const bootstrapper = new PythonRuntimeBootstrapper();
      await expect(bootstrapper.ensureReady(makeBrowserWindow())).resolves.toBeDefined();
    });
  });
});
