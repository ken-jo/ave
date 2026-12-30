import { scrubDiagnosticSecrets } from "../shared/dlp.js";
import { proxyDoorEnvironment } from "./proxy-door.js";
import type { MainWindow } from "./main-window-host.js";
// Prepare Python lazily when a plugin needs a non-ready runtime. Lockfiles must ship inside the installed plugin; never resolve through sibling source checkouts.

import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isResolvedPathWithin } from "../plugins/plugin-storage-containment.js";

import { t } from "../i18n/index.js";
import { createLogger } from "../lib/logger.js";
import { renameDirectoryOnce } from "../lib/transient-fs-lock-retry.js";
import { resolvePluginPaths } from "../plugins/plugin-paths.js";
import { readPluginRegistry, resolveManifestPathsFromRegistry } from "../plugins/registry.js";
import type { PluginManifest } from "../plugins/types.js";
import { resolveUvTarget, type ManagedPythonDownload, type UvTarget } from "../../scripts/uv-targets.mjs";
import { AVE_HOME_RUNTIME_DIRECTORY, AVE_RUNTIME_LAYOUT, aveHome, assertAveHomeRuntimeBoundary } from "../shared/ave-home.js";
import { proxyUrlFromPacEntry } from "../shared/pac-proxy.js";
import {
  assertManagedChildProcessAdmissionOpen,
  trackManagedChildProcess,
} from "./managed-child-processes.js";
import { assertPackagedManagedPythonEvidence, resolveBundledUvBinaryPath } from "./uv-runtime.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { ManagedPythonUnverifiedError } from "../permissions/mxc-extension-errors.js";
import { assertManagedPythonBootstrap, assertOrdinaryManagedPythonPath, managedPythonMarkerMatches, type ManagedPythonBinding } from "../permissions/managed-python-worker.js";
import { prepareManagedPythonBootstrap } from "../permissions/managed-python-bootstrap-publish.js";
const log = createLogger("python-runtime");

type BootstrapPhase =
  | "pending"
  | "installing-python"
  | "installing-deps"
  | "verifying"
  | "ready"
  | "error";

export interface PythonRuntimeBootstrapStatus {
  phase: BootstrapPhase;
  msg: string;
  pct: number;
}

export interface RuntimeResult {
  pythonPath: string;
  venvPath: string;
  managedPython?: ManagedPythonBinding;
}

interface ReadySentinel {
  at: string;
  uvVersion: string;
  pythonVersion: string;
}

const aveRuntimeDir = (): string => path.join(aveHome(), AVE_HOME_RUNTIME_DIRECTORY);
const UV_STDERR_TAIL_LIMIT_CHARS = 12_000;
// Keep the cache beside the venv: hardlinks fail across volumes, including junctions and redirected profiles.

const LOCK_FILE_RESOURCE_NAME = "python-requirements.lock";
const runtimeSetupLocks = new Map<string, Promise<RuntimeResult>>();

function appendTail(existing: string, next: string, limitChars: number): string {
  const combined = existing + next;
  return combined.length > limitChars ? combined.slice(-limitChars) : combined;
}

function summarizeUvCommand(args: string[]): string {
  return ["uv", ...args.slice(0, 3)].join(" ");
}

export interface PythonRuntimeBootstrapperOptions {
  // Test/embedding injection: absolute plugin.json paths whose directory may contain the Python requirements lockfile.
  pluginManifestPaths?: string[];
  // Test/embedding injection: plugin root directories to scan directly.
  pluginRoots?: string[];
  // Registry to inspect for installed plugin manifest paths.
  registryPath?: string;
  // Mostly for tests; defaults to python-requirements.lock.
  lockFileName?: string;
  // Mostly for tests; defaults to ~/.ave/runtime/uv.
  uvRuntimeDir?: string;
  // Runtime root. Host-managed Python envs use ~/.ave/runtime/python-envs/<lockHash>.
  runtimeDir?: string;
  // Exact lockfile selected by a plugin prepare path.
  lockFilePath?: string;
  // Main injects the OS PAC resolver so this module stays independent of the desktop runtime; absent resolution supplies no proxy variables.
  resolveOsProxy?: (url: string) => Promise<string>;
  // Force uv pip sync even when a ready sentinel exists.
  forceSetup?: boolean;
  // Optional observer for status surfaces that need scoped progress.
  onStatus?: (status: PythonRuntimeBootstrapStatus) => void;
}

export function buildPipSyncArgs(
  lockFile: string,
  pythonPath: string,
): string[] {
  return ["pip", "sync", lockFile, "--python", pythonPath];
}

export function buildPipSyncFallbackArgs(
  lockFile: string,
  pythonPath: string,
  platform: NodeJS.Platform = process.platform,
): string[] | null {
  if (platform !== "win32") return null;
  return [...buildPipSyncArgs(lockFile, pythonPath), "--no-cache", "--link-mode", "copy"];
}

// Probe each provisioning origin because OS proxy routing may mix direct and proxied hosts.
const UV_EGRESS_PROBE_URLS = [
  "https://pypi.org/simple/",
  "https://files.pythonhosted.org/",
  "https://releases.astral.sh/github/python-build-standalone/releases/download/",
  "https://github.com/astral-sh/python-build-standalone/releases/",
  "https://astral.sh/",
] as const;

// Derive proxy variables from OS configuration, never inherited shell variables that may contain credentials.
// Use NO_PROXY for direct hosts; refuse multiple distinct proxies because environment variables cannot represent per-host routing.
export function uvProxyEnvFromPacResolutions(
  resolutions: ReadonlyArray<readonly [url: string, pac: string]>,
): Record<string, string> {
  let proxy: string | undefined;
  const proxied: string[] = [];
  const direct: string[] = [];
  for (const [url, pac] of resolutions) {
    const first = pac.split(";")[0] ?? "";
    const host = new URL(url).hostname;
    if (first.trim().toUpperCase() === "DIRECT") {
      direct.push(host);
      continue;
    }
    const proxyUrl = proxyUrlFromPacEntry(first);
    if (!proxyUrl) throw new Error(t("be_pythonRuntime.errProxyRouteUnsupported", { host }));
    if (proxy !== undefined && proxy !== proxyUrl) {
      throw new Error(t("be_pythonRuntime.errProxyRoutesIncompatible"));
    }
    proxy = proxyUrl;
    proxied.push(host);
  }
  if (proxy === undefined) return {};
  // NO_PROXY matches subdomains as well as the listed domain.
  if (proxied.some((host) => direct.some((domain) => host === domain || host.endsWith(`.${domain}`)))) {
    throw new Error(t("be_pythonRuntime.errProxyRoutesIncompatible"));
  }
  return {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    ...(direct.length > 0 ? { NO_PROXY: direct.join(",") } : {}),
  };
}

export class PythonRuntimeBootstrapper {
  // Resolved once — see {@link PythonRuntimeBootstrapper.uvEgressEnv}.
  private uvEgressEnvOnce: Promise<Record<string, string>> | null = null;
  private mainWindow: MainWindow | null = null;
  private pluginRuntimeDir: string | undefined;
  private confinedPython?: { download: ManagedPythonDownload; marker: Readonly<Record<string, string>>; image: string };

  constructor(private readonly options: PythonRuntimeBootstrapperOptions = {}) {}

  private runtimeDir(): string {
    return this.options.runtimeDir ?? aveRuntimeDir();
  }

  private venvDir(): string {
    return path.join(this.runtimeDir(), AVE_RUNTIME_LAYOUT.venv);
  }

  private pythonInstallDir(): string {
    return path.join(this.runtimeDir(), AVE_RUNTIME_LAYOUT.python);
  }

  private uvCacheDir(): string {
    return path.join(this.runtimeDir(), "uv-cache");
  }

  private logsDir(): string {
    return path.join(this.runtimeDir(), "logs");
  }

  private setupLogPath(): string {
    return path.join(this.logsDir(), "setup.log");
  }

  private readySentinelPath(): string {
    return path.join(this.venvDir(), ".ready");
  }

  async ensureReady(mainWindow: MainWindow | null): Promise<RuntimeResult> {
    this.mainWindow = mainWindow;
    this.getCurrentUvTarget();
    const pythonPath = this.getPythonPath();
    const result: RuntimeResult = { pythonPath, venvPath: this.venvDir() };

    // Repair existing file modes best-effort at boot; mode-on-write cannot harden older files and Windows mode bits are inert.
    await this.repairLegacyFileModes();

    return this.ensureSetupOnce(result);
  }

  // Prepare the runtime after a plugin is installed in the current session. Returns null when the manifest has no accessible lockfile so non-Python
  // plugins do not turn install into a Python bootstrap attempt.
  async ensureReadyForPluginManifest(
    manifestPath: string,
    mainWindow: MainWindow | null,
    onStatus?: (status: PythonRuntimeBootstrapStatus) => void,
    confined = false,
  ): Promise<RuntimeResult | null> {
    const lockFileName = this.options.lockFileName ?? LOCK_FILE_RESOURCE_NAME;
    const candidates = await this.lockCandidatesFromManifest(manifestPath, lockFileName);
    let selectedLockFile: string | undefined;
    for (const candidate of candidates) {
      try {
        await fs.access(candidate);
        selectedLockFile = candidate;
        break;
      } catch {
        // try next candidate
      }
    }
    if (!selectedLockFile) {
      await this.log(`[python-runtime] plugin has no accessible Python lockfile — skip runtime prepare (${manifestPath})`);
      return null;
    }

    const lockDigest = sha256Hex(await fs.readFile(selectedLockFile));
    const target = this.getCurrentUvTarget();
    const runtimeDir = path.join(aveRuntimeDir(), AVE_RUNTIME_LAYOUT.pythonEnvs, `${target.dir}-py312-${lockDigest.slice(0, 24)}`);
    const bootstrapper = new PythonRuntimeBootstrapper({
      ...this.options,
      pluginManifestPaths: [
        manifestPath,
        ...(this.options.pluginManifestPaths ?? []).filter((p) => p !== manifestPath),
      ],
      lockFilePath: selectedLockFile,
      runtimeDir,
      forceSetup: false,
      onStatus: onStatus ?? this.options.onStatus,
    });
    bootstrapper.pluginRuntimeDir = runtimeDir;
    if (!confined) return bootstrapper.ensureReady(mainWindow);
    try {
      const download = target.managedPython;
      if (!download || !/^[0-9a-f]{64}$/.test(download.sha256)) throw new ManagedPythonUnverifiedError();
      const marker = Object.freeze({ lockDigest, target: target.dir, build: download.key, archiveSha256: download.sha256, uvSha256: download.uvBinarySha256 });
      const image = path.join(bootstrapper.pythonInstallDir(), download.key, "python.exe");
      bootstrapper.confinedPython = { download, marker, image };
      const result = await bootstrapper.ensureReady(mainWindow);
      const assertRuntimeCurrent = () => {
        assertOrdinaryManagedPythonPath(image, false);
        if (!managedPythonMarkerMatches(bootstrapper.readySentinelPath(), marker)) throw new ManagedPythonUnverifiedError();
      };
      assertRuntimeCurrent();
      await prepareManagedPythonBootstrap(image);
      assertRuntimeCurrent();
      const assertCurrent = () => {
        assertRuntimeCurrent();
        assertManagedPythonBootstrap(image);
      };
      return { ...result, managedPython: Object.freeze({ image, launcher: result.pythonPath,
        sitePackages: path.join(result.venvPath, "Lib", "site-packages"), assertCurrent }) };
    } catch (error) {
      if (error instanceof ManagedPythonUnverifiedError) throw error;
      throw new ManagedPythonUnverifiedError();
    }
  }

  private async hasExistingVenv(venvDir: string): Promise<boolean> {
    try {
      if (!(await fs.lstat(venvDir)).isDirectory()) return false;
      return (await fs.lstat(path.join(venvDir, "pyvenv.cfg"))).isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  private async resolveVenvToClear(venvDir: string): Promise<string | undefined> {
    if (!await this.hasExistingVenv(venvDir)) return undefined;

    const runtimeRoot = aveRuntimeDir();
    if (path.relative(runtimeRoot, this.runtimeDir()) !== "" && this.runtimeDir() !== this.pluginRuntimeDir) {
      throw new Error(t("be_pythonRuntime.errUnsafeVenvClear"));
    }
    assertAveHomeRuntimeBoundary();
    const realRoot = await fs.realpath(runtimeRoot);
    const realVenv = await fs.realpath(venvDir);
    const expectedVenv = path.join(realRoot, path.relative(runtimeRoot, venvDir));
    if (!isResolvedPathWithin(realRoot, realVenv) || path.relative(expectedVenv, realVenv) !== "") {
      throw new Error(t("be_pythonRuntime.errUnsafeVenvClear"));
    }
    return realVenv;
  }

  private async checkSentinel(): Promise<boolean> {
    if (this.confinedPython) {
      if (!managedPythonMarkerMatches(this.readySentinelPath(), this.confinedPython.marker)) return false;
      assertPackagedManagedPythonEvidence(this.getCurrentUvTarget());
      return true;
    }
    try {
      await fs.access(this.readySentinelPath());
      return true;
    } catch {
      return false;
    }
  }

  private async writeSentinel(uvVersion: string, pythonVersion: string): Promise<void> {
    const data: ReadySentinel = {
      ...this.confinedPython?.marker,
      at: new Date().toISOString(),
      uvVersion,
      pythonVersion,
    };
    await fs.writeFile(this.readySentinelPath(), JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  }

  private async ensureSetupOnce(result: RuntimeResult): Promise<RuntimeResult> {
    const lockKey = path.resolve(this.runtimeDir());
    const existing = runtimeSetupLocks.get(lockKey);
    if (existing) {
      await existing;
      if (!this.confinedPython || await this.checkSentinel()) return result;
      return this.ensureSetupOnce(result);
    }

    const setupTask = this.setupIfStillNeeded(result);
    runtimeSetupLocks.set(lockKey, setupTask);
    try {
      return await setupTask;
    } finally {
      if (runtimeSetupLocks.get(lockKey) === setupTask) {
        runtimeSetupLocks.delete(lockKey);
      }
    }
  }

  private async setupIfStillNeeded(result: RuntimeResult): Promise<RuntimeResult> {
    if (!this.options.forceSetup && await this.checkSentinel()) {
      this.sendStatus({ phase: "ready", msg: t("be_pythonRuntime.statusReadyCached"), pct: 100 });
      await this.log("[python-runtime] .ready sentinel found — skip setup");
      return result;
    }

    await this.setup();
    return result;
  }

  private async setup(): Promise<void> {
    const venvDir = this.venvDir();
    const confined = this.confinedPython;
    if (confined) {
      await this.ensureDirs();
      if (await fs.lstat(venvDir).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return false;
      })) assertOrdinaryManagedPythonPath(venvDir, true);
    }
    const venvToClear = await this.resolveVenvToClear(venvDir);
    if (!confined) await this.ensureDirs();

    const uvBin = this.getUvBinaryPath();
    if (confined) {
      if (sha256Hex(await fs.readFile(uvBin)) !== confined.download.uvBinarySha256) throw new ManagedPythonUnverifiedError();
      await fs.rm(this.readySentinelPath(), { force: true });
    }
    await this.log(`[python-runtime] uv binary: ${uvBin}`);

    try {
      await fs.access(uvBin);
    } catch {
      throw new Error(t("be_pythonRuntime.errUvBinaryNotFound", { uvBin }));
    }

    this.sendStatus({ phase: "installing-python", msg: t("be_pythonRuntime.statusInstallingPython"), pct: 10 });
    await this.log("[python-runtime] Step 1: uv python install 3.12");
    const uvVersion = confined
      ? await this.installConfinedPython(uvBin, confined.download)
      : await this.rebuildStep(() => this.runUv(uvBin, [
        "python", "install", "3.12", "--no-bin", "--no-registry",
      ], { UV_PYTHON_INSTALL_DIR: this.pythonInstallDir() }));

    this.sendStatus({ phase: "installing-python", msg: t("be_pythonRuntime.statusCreatingVenv"), pct: 30 });
    await this.log("[python-runtime] Step 2: uv venv");
    if (confined) assertOrdinaryManagedPythonPath(confined.image, false);
    const venvArgs = ["venv", venvToClear ?? venvDir, "--python", confined?.image ?? "3.12"];
    if (confined) venvArgs.push("--no-config", "--no-python-downloads");
    if (venvToClear !== undefined) venvArgs.push("--clear");
    await this.runUv(uvBin, venvArgs, {
      UV_PYTHON_INSTALL_DIR: this.pythonInstallDir(),
    });

    // pip sync consumes the pinned lockfile directly and does not accept --frozen.
    this.sendStatus({ phase: "installing-deps", msg: t("be_pythonRuntime.statusInstallingDeps"), pct: 40 });
    await this.log("[python-runtime] Step 3: uv pip sync");
    const lockFile = await this.findLockFile();
    const pythonPath = this.getPythonPath();
    const syncEnv = { UV_PYTHON_INSTALL_DIR: this.pythonInstallDir() };
    try {
      await this.runUv(uvBin, buildPipSyncArgs(lockFile, pythonPath), syncEnv);
    } catch (error) {
      const fallbackArgs = buildPipSyncFallbackArgs(lockFile, pythonPath);
      if (!fallbackArgs) throw this.rebuildNeeded(error);

      await this.log(
        `[python-runtime] cached dependency sync failed on Windows; retrying once with a fresh temporary cache in copy mode: ${(error as Error).message}`,
      );
      await this.rebuildStep(() => this.runUv(uvBin, fallbackArgs, {
        ...syncEnv,
        UV_LINK_MODE: "copy",
      }));
    }

    this.sendStatus({ phase: "verifying", msg: t("be_pythonRuntime.statusVerifying"), pct: 85 });
    await this.log("[python-runtime] Step 4: import verification");
    const pythonVersion = await this.verifyImports(confined?.image);
    if (confined && (pythonVersion !== confined.download.key.split("-")[1]
      || sha256Hex(await fs.readFile(lockFile)) !== confined.marker.lockDigest)) throw new ManagedPythonUnverifiedError();

    const uvVersionStr = uvVersion.trim().split("\n")[0] ?? "unknown";
    await this.writeSentinel(uvVersionStr, pythonVersion);
    await this.log(`[python-runtime] .ready sentinel written — python: ${pythonVersion}`);

    this.sendStatus({ phase: "ready", msg: t("be_pythonRuntime.statusReady"), pct: 100 });
  }

  private async installConfinedPython(uvBin: string, download: ManagedPythonDownload): Promise<string> {
    const stage = await fs.mkdtemp(path.join(this.runtimeDir(), ".python-"));
    const fresh = path.join(stage, "fresh");
    const previous = path.join(stage, "previous");
    const install = this.pythonInstallDir();
    try {
      const result = await this.runUv(uvBin, [
        "python", "install", download.key, "--no-bin", "--no-registry", "--no-config", "--no-cache",
      ], { UV_PYTHON_INSTALL_DIR: fresh });
      assertOrdinaryManagedPythonPath(path.join(fresh, download.key, "python.exe"), false);
      assertOrdinaryManagedPythonPath(install, true);
      await renameDirectoryOnce(install, previous);
      try {
        await renameDirectoryOnce(fresh, install);
      } catch (error) {
        await renameDirectoryOnce(previous, install);
        throw error;
      }
      return result;
    } finally {
      // If rollback failed, preserve the previous installation under the runtime.
      if (await fs.lstat(install).then(() => true, () => false)) await fs.rm(stage, { force: true, recursive: true });
    }
  }

  // The two steps that download (the interpreter and the locked packages) are what a reset runtime folder needs the network for.
  // Their failure is the "rebuild needed" state; every other setup failure keeps its own message.
  private rebuildNeeded(error: unknown): Error {
    return new Error(t("be_pythonRuntime.errRebuildNeeded", { message: (error as Error).message }), { cause: error });
  }

  private async rebuildStep<T>(step: () => Promise<T>): Promise<T> {
    try { return await step(); }
    catch (error) { throw this.rebuildNeeded(error); }
  }

  getPythonPath(): string {
    if (process.platform === "win32") {
      return path.join(this.venvDir(), "Scripts", "python.exe");
    }
    return path.join(this.venvDir(), "bin", "python");
  }

  private getUvBinaryPath(): string {
    return resolveBundledUvBinaryPath({
      requireDevBinary: false,
      requireManagedPython: this.confinedPython !== undefined,
      uvRuntimeDir: this.options.uvRuntimeDir,
    });
  }

  private getCurrentUvTarget(): UvTarget {
    return resolveUvTarget(process.platform, process.arch);
  }

  private async lockCandidatesFromManifest(
    manifestPath: string,
    lockFileName: string,
  ): Promise<string[]> {
    const manifestDir = path.dirname(manifestPath);
    const candidates: string[] = [];
    try {
      const raw = await fs.readFile(manifestPath, "utf-8");
      const manifest = JSON.parse(raw) as Pick<PluginManifest, "python">;
      const declared =
        typeof manifest.python?.requirementsLock === "string"
          ? manifest.python.requirementsLock
          : undefined;
      if (declared && declared.length > 0) {
        if (path.isAbsolute(declared)) {
          await this.log(`[python-runtime] plugin manifest lockfile declaration rejected (absolute path): ${manifestPath}`);
        } else {
          const resolved = path.resolve(manifestDir, declared);
          if (isResolvedPathWithin(manifestDir, resolved)) {
            candidates.push(resolved);
          } else {
            await this.log(`[python-runtime] plugin manifest lockfile declaration rejected (outside plugin directory): ${manifestPath}`);
          }
        }
      }
    } catch (err) {
      await this.log(`[python-runtime] plugin manifest lockfile declaration unreadable (${manifestPath}): ${(err as Error).message}`);
    }
    candidates.push(path.join(manifestDir, lockFileName));
    return candidates;
  }

  private async collectLockFileCandidates(): Promise<string[]> {
    const lockFileName = this.options.lockFileName ?? LOCK_FILE_RESOURCE_NAME;
    const candidates: string[] = [];

    for (const manifestPath of this.options.pluginManifestPaths ?? []) {
      candidates.push(...await this.lockCandidatesFromManifest(manifestPath, lockFileName));
    }
    for (const pluginRoot of this.options.pluginRoots ?? []) {
      candidates.push(path.join(pluginRoot, lockFileName));
    }

    const registryPath = this.options.registryPath ?? resolvePluginPaths().registryPath;
    try {
      const registry = await readPluginRegistry(registryPath);
      for (const manifestPath of resolveManifestPathsFromRegistry(registryPath, registry.plugins)) {
        candidates.push(...await this.lockCandidatesFromManifest(manifestPath, lockFileName));
      }
    } catch (err) {
      await this.log(`[python-runtime] registry lockfile discovery skipped (${registryPath}): ${(err as Error).message}`);
    }

    return [...new Set(candidates)];
  }

  private async findLockFile(): Promise<string> {
    if (this.options.lockFilePath) return this.options.lockFilePath;
    const candidates = await this.collectLockFileCandidates();
    for (const candidate of candidates) {
      try {
        await fs.access(candidate);
        return candidate;
      } catch {
        // try next candidate
      }
    }
    throw new Error(
      t("be_pythonRuntime.errLockFileNotFound", {
        paths: candidates.length > 0 ? candidates.map((candidate) => `- ${candidate}`).join("\n") : t("be_pythonRuntime.errLockFileNone"),
      })
    );
  }

  // Provision dependencies before worker confinement; persistent workers use the governed spawn path.
  // Resolve network configuration once per bootstrapper so it cannot change mid-provision.
  private uvEgressEnv(): Promise<Record<string, string>> {
    this.uvEgressEnvOnce ??= (async () => {
      const env: Record<string, string> = {
        // Use native TLS trust; a corporate-only SSL_CERT_FILE would replace public roots and break package downloads.
        UV_SYSTEM_CERTS: "1",
      };
      const resolve = this.options.resolveOsProxy;
      if (!resolve) return env;
      const resolutions = await Promise.all(UV_EGRESS_PROBE_URLS.map(async (url) => {
        try {
          return [url, await resolve(url)] as const;
        } catch (error) {
          const host = new URL(url).hostname;
          throw new Error(t("be_pythonRuntime.errProxyRouteLookupFailed", { host }), { cause: error });
        }
      }));
      return { ...env, ...uvProxyEnvFromPacResolutions(resolutions) };
    })();
    return this.uvEgressEnvOnce;
  }

  private async runUv(
    uvBin: string,
    args: string[],
    extraEnv: Record<string, string> = {}
  ): Promise<string> {
    // An entered proxy may change between two steps; the door follows it.
    const door = await proxyDoorEnvironment();
    const egressEnv = door ? { UV_SYSTEM_CERTS: "1", ...door } : await this.uvEgressEnv();
    return new Promise((resolve, reject) => {
      // Whitelist-only env — only the uv subprocess needs PATH/HOME/locale. uv only needs PATH + HOME + locale + tmp dirs. Callers supply UV_PYTHON_INSTALL_DIR via extraEnv.
      const allowedEnvKeys = new Set<string>([
        "PATH",
        "HOME",
        "USERPROFILE",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "TEMP",
        "TMP",
        "SYSTEMROOT",
        "NODE_ENV",
        // Allow cache-location and hardlink-mode overrides for layouts that still cross volumes through junctions.
        "UV_CACHE_DIR",
        "UV_LINK_MODE",
      ]);
      const env: NodeJS.ProcessEnv = {};
      for (const key of allowedEnvKeys) {
        const value = process.env[key];
        if (value !== undefined) env[key] = value;
      }
      // Derived from the OS, not inherited from this process: the allow-list above deliberately does NOT carry the ambient proxy variables.
      Object.assign(env, egressEnv);
      Object.assign(env, extraEnv);
      // uv가 interactive prompt를 띄우지 않도록
      env.UV_NO_PROGRESS = "1";
      // Default uv cache co-located with the Ave runtime; user-provided UV_CACHE_DIR (via the whitelist above or extraEnv) takes precedence.
      if (env.UV_CACHE_DIR === undefined) {
        env.UV_CACHE_DIR = this.uvCacheDir();
      }

      assertManagedChildProcessAdmissionOpen("python-runtime:uv");
      const proc = spawn(uvBin, args, { windowsHide: true, env, stdio: ["ignore", "pipe", "pipe"] });
      trackManagedChildProcess(proc, { label: "python-runtime:uv" });

      let stdout = "";
      let stderr = "";
      let stderrBytes = 0;
      let stderrChunks = 0;

      proc.stdout.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        stdout += text;
      });

      proc.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        stderr = appendTail(stderr, text, UV_STDERR_TAIL_LIMIT_CHARS);
        stderrBytes += chunk.byteLength;
        stderrChunks += 1;
      });

      proc.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") {
          reject(new Error(t("be_pythonRuntime.errUvExecEnoent", { uvBin })));
        } else {
          reject(new Error(t("be_pythonRuntime.errUvExecError", { message: err.message })));
        }
      });

      proc.on("close", (code) => {
        if (stderrBytes > 0) {
          log.debug(
            {
              command: summarizeUvCommand(args),
              stderrBytes,
              stderrChunks,
            },
            "uv stderr suppressed; retained tail for failures",
          );
        }
        if (code === 0) {
          resolve(stdout);
        } else {
          reject(
            new Error(
              t("be_pythonRuntime.errUvCommandFailed", { code: String(code), args: args.join(" "), stderr: scrubDiagnosticSecrets(stderr.slice(-1000)) })
            )
          );
        }
      });
    });
  }

  // Import verification is setup-only and runs before worker confinement; see runUv.
  private runPython(pythonBin: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      // Whitelist-only env — same rationale as runUv(). Only OS-essential variables propagate into the verification subprocess so that no host secrets
      // (OPENAI_API_KEY, AWS creds, …) are leaked.
      const allowedEnvKeys = new Set<string>([
        "PATH",
        "HOME",
        "USERPROFILE",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "TEMP",
        "TMP",
        "SYSTEMROOT",
        "NODE_ENV",
      ]);
      const safeEnv: NodeJS.ProcessEnv = {};
      for (const key of allowedEnvKeys) {
        const value = process.env[key];
        if (value !== undefined) safeEnv[key] = value;
      }
      assertManagedChildProcessAdmissionOpen("python-runtime:python");
      const proc = spawn(pythonBin, args, { windowsHide: true, env: safeEnv, stdio: ["ignore", "pipe", "pipe"] });
      trackManagedChildProcess(proc, { label: "python-runtime:python" });

      let stdout = "";
      let stderr = "";

      proc.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      proc.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });

      proc.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") {
          reject(new Error(t("be_pythonRuntime.errPythonExecEnoent", { pythonBin })));
        } else {
          reject(new Error(t("be_pythonRuntime.errPythonExecError", { message: err.message })));
        }
      });

      proc.on("close", (code) => {
        if (code === 0) {
          resolve(stdout.trim());
        } else {
          reject(
            new Error(
              t("be_pythonRuntime.errPythonVerifyFailed", { code: String(code), stdout, stderr: stderr.slice(-500) })
            )
          );
        }
      });
    });
  }

  private async verifyImports(pythonBin = this.getPythonPath()): Promise<string> {
    const verifyScript = [
      "import sys",
      "print(sys.version.split()[0])",
    ].join("; ");

    const args = this.confinedPython ? ["-I", "-S", "-B", "-c", verifyScript] : ["-c", verifyScript];
    const version = await this.runPython(pythonBin, args).catch((err: Error) => {
      throw new Error(t("be_pythonRuntime.errRuntimeVerifyFailed", { message: err.message }));
    });

    return version;
  }

  private sendStatus(status: PythonRuntimeBootstrapStatus): void {
    try {
      this.options.onStatus?.(status);
    } catch (err) {
      log.warn("python runtime status observer failed: %s", (err as Error).message);
    }
    try {
      this.mainWindow?.webContents.send("bootstrap.status", status);
    } catch {
      // 윈도우가 아직 준비되지 않은 경우 무시
    }
  }

  private async ensureDirs(): Promise<void> {
    // The runtime folder is a protected boundary only boot creates; recreating a moved one here would leave it unprotected.
    if (isResolvedPathWithin(aveRuntimeDir(), this.runtimeDir())) assertAveHomeRuntimeBoundary();
    if (this.confinedPython) {
      const root = aveRuntimeDir();
      const relative = path.relative(root, this.runtimeDir());
      const ensure = async (directory: string) => {
        try { await fs.mkdir(directory); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        assertOrdinaryManagedPythonPath(directory, true);
      };
      let current = root;
      assertOrdinaryManagedPythonPath(current, true);
      for (const part of relative.split(path.sep)) {
        current = path.join(current, part);
        await ensure(current);
      }
      for (const directory of [this.logsDir(), this.pythonInstallDir(), this.uvCacheDir()]) await ensure(directory);
      return;
    }
    // ~/.ave/<feature>/ namespace rule: directories owner-only (0o700).
    await fs.mkdir(this.runtimeDir(), { recursive: true, mode: 0o700 });
    await fs.mkdir(this.logsDir(), { recursive: true, mode: 0o700 });
    await fs.mkdir(this.pythonInstallDir(), { recursive: true, mode: 0o700 });
    await fs.mkdir(this.uvCacheDir(), { recursive: true, mode: 0o700 });
  }

  // One-shot chmod sweep for files created by older installs (umask default 0o644). Idempotent — chmod to already-correct mode is a no-op. Skipped on
  // Windows where mode bits are meaningless. Each chmod is best-effort; failure for one file does not skip the others.
  private async repairLegacyFileModes(): Promise<void> {
    if (process.platform === "win32") return;

    // Files: 0o600 (owner-only rw)
    const fileTargets: Array<{ path: string; mode: number }> = [
      { path: this.readySentinelPath(), mode: 0o600 },
      { path: this.setupLogPath(), mode: 0o600 },
    ];
    // Directories: 0o700 (owner-only rwx). Pre-fix dirs created at default 0o755 are world-traversable — minor info leak (directory listing only, not
    // contents), but tightening matches the namespace rule.
    const dirTargets: Array<{ path: string; mode: number }> = [
      { path: this.runtimeDir(), mode: 0o700 },
      { path: this.venvDir(), mode: 0o700 },
      { path: this.logsDir(), mode: 0o700 },
      { path: this.uvCacheDir(), mode: 0o700 },
    ];

    for (const { path: target, mode } of [...fileTargets, ...dirTargets]) {
      try {
        await fs.chmod(target, mode);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") continue; // first install — entry not yet created
        log.warn(`repairLegacyFileModes failed for ${target}: ${(err as Error).message}`);
      }
    }

    // Materialized uv binaries: walk `<uvRuntimeDir>/<arch>/<sha>/<bin>` and chmod each to 0o700. Pre-fix legacy installs left these at 0o755
    // (world-read+exec). Owner-only is the contract going forward.
    const uvRuntimeDir = this.options.uvRuntimeDir ?? path.join(this.runtimeDir(), "uv");
    await this.repairLegacyUvBinaryModes(uvRuntimeDir);
  }

  // Derive the binary basename from the platform target so mode repair cannot drift from runtime resolution.
  private async repairLegacyUvBinaryModes(uvRuntimeDir: string): Promise<void> {
    const binBasename = resolveUvTarget(process.platform, process.arch).bin;
    let archDirs: string[];
    try {
      archDirs = await fs.readdir(uvRuntimeDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      log.warn(`repairLegacyUvBinaryModes readdir(${uvRuntimeDir}) failed: ${(err as Error).message}`);
      return;
    }
    for (const arch of archDirs) {
      const archPath = path.join(uvRuntimeDir, arch);
      let shaDirs: string[];
      try {
        shaDirs = await fs.readdir(archPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          // Parity with outer warn — pre-fix this catch was silent and a permission-denied arch dir disappeared without trace.
          log.warn(`repairLegacyUvBinaryModes readdir(${archPath}) failed: ${(err as Error).message}`);
        }
        continue;
      }
      for (const sha of shaDirs) {
        const binPath = path.join(archPath, sha, binBasename);
        try {
          await fs.chmod(binPath, 0o700);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ENOENT") continue;
          log.warn(`repairLegacyUvBinaryModes chmod(${binPath}) failed: ${(err as Error).message}`);
        }
      }
    }
  }

  private async log(msg: string): Promise<void> {
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    try {
      await fs.mkdir(this.logsDir(), { recursive: true, mode: 0o700 });
      await fs.appendFile(this.setupLogPath(), line, { encoding: "utf8", mode: 0o600 });
    } catch {
      // 로그 실패는 무시 (non-fatal)
    }
    log.info(msg);
  }
}
