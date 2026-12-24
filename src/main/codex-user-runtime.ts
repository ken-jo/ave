// Discover the user-installed CLI and require a native executable, minimum version, disabled-feature support, and compatible protocol schema. Probe
// startup failure is distinct from an incompatible binary; the minimum version must pass schema and exact-argv initialization checks.
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CODEX_CLI_MINIMUM_VERSION } from "../shared/codex-subscription.js";
import { meetsMinimumCliVersion } from "../shared/subscription-runtime.js";
import { assertCodexCompanionLocation, openExecutableFile } from "./codex-executable-artifact.js";
import {
  assertCodexLocations, assertCodexPrivateRuntimeDirectory, CodexExecutableLocationError,
  createPrivateDirectories, createPrivateTempDirectory,
} from "./codex-executable-location.js";
import {
  CODEX_SCHEMA_FILES,
  missingCodexProtocolRequirements,
} from "./codex-protocol-requirements.js";
import {
  CODEX_DISABLED_FEATURES,
  sanitizedCodexConversationEnvironment,
  validateCodexRuntimeDirectory,
} from "./codex-conversation-runtime.js";
import { forceKillManagedChildProcess } from "./managed-child-processes.js";
import { homebrewLocationTrust, type HomebrewCli } from "./homebrew-location-trust.js";
import { InstalledCliCheck, isAbsentPath, isStartableCliPath, resolveRunnableFile, type InstalledCli, type WindowsCliFiles } from "./installed-cli.js";
import { isNativeExecutableFile } from "./native-executable-format.js";
import { removeCodexCopies } from "./subscription-runtime-copies.js";
import {
  cliEnvironmentValue,
  cliExecutableCandidates,
  cliPathApi,
  usableCliDirectory,
  type CliDiscoveryEnvironment,
} from "./user-cli-discovery.js";
import { spawnCodexNative } from "./codex-native-spawn.js";
import { platformFor } from "../shared/platform.js";

export type CodexUserRuntimeErrorCode =
  // No `codex` was found.
  | "codex-runtime-not-installed"
  // The first `codex` found is not a native executable Ave can run.
  | "codex-runtime-invalid-executable"
  | "codex-runtime-unsafe-location"
  | "codex-runtime-version-unsupported"
  // The version is new enough but the protocol or features Ave needs are missing.
  | "codex-runtime-incompatible"
  // A probe could not run to completion; says nothing about compatibility.
  | "codex-runtime-start-failed";

export class CodexUserRuntimeError extends Error {
  constructor(
    readonly code: CodexUserRuntimeErrorCode,
    // The version the binary reported, when it got that far.
    readonly version: string | null = null,
    // For `codex-runtime-incompatible`: each missing requirement.
    readonly missing: readonly string[] = [],
  ) {
    super(code);
    this.name = "CodexUserRuntimeError";
  }
}

export interface CodexResolvedRuntime {
  readonly executable: string;
  readonly version: string;
}

const PROBE_TIMEOUT_MS = 20_000;
const MAX_PROBE_OUTPUT_BYTES = 256 * 1024;
const LAUNCHER_PACKAGE_NAME = "@openai/codex";
// A network share is allowed here because the full check looks at who can write to the program's folders.
const CODEX_WINDOWS_FILES: WindowsCliFiles = { names: /\.exe$/iu, shares: true };
// The cask holds the whole package or, in some versions, the bare program named after its platform.
const CODEX_HOMEBREW: HomebrewCli = {
  command: "codex",
  casks: ["codex"],
  caskProgram: /^(?:bin\/codex|codex-[a-z0-9_]+-(?:apple-darwin|unknown-linux-musl))$/u,
  npmScope: "@openai",
};

interface PlatformTarget {
  readonly packageName: string;
  readonly targetTriple: string;
}

// The per-platform packages the npm launcher selects, and their vendor triples.
const LAUNCHER_PLATFORM_TARGETS: Partial<Record<NodeJS.Platform, Partial<Record<NodeJS.Architecture, PlatformTarget>>>> = {
  darwin: {
    x64: { packageName: "@openai/codex-darwin-x64", targetTriple: "x86_64-apple-darwin" },
    arm64: { packageName: "@openai/codex-darwin-arm64", targetTriple: "aarch64-apple-darwin" },
  },
  linux: {
    x64: { packageName: "@openai/codex-linux-x64", targetTriple: "x86_64-unknown-linux-musl" },
    arm64: { packageName: "@openai/codex-linux-arm64", targetTriple: "aarch64-unknown-linux-musl" },
  },
  win32: {
    x64: { packageName: "@openai/codex-win32-x64", targetTriple: "x86_64-pc-windows-msvc" },
    arm64: { packageName: "@openai/codex-win32-arm64", targetTriple: "aarch64-pc-windows-msvc" },
  },
};

export type CodexDiscoveryEnvironment = CliDiscoveryEnvironment;

// Search absolute PATH entries before known install locations; desktop launches may omit those locations, and relative entries are untrusted.
export function codexExecutableCandidates(discovery: CodexDiscoveryEnvironment): string[] {
  const { platform, env, homeDir } = discovery;
  const paths = cliPathApi(platform);
  const installLocations: string[] = [];
  const installDir = usableCliDirectory(cliEnvironmentValue(env, "CODEX_INSTALL_DIR", platform), platform);
  if (platform === "win32") {
    if (installDir) installLocations.push(paths.join(installDir, "codex.exe"));
    const localAppData = usableCliDirectory(cliEnvironmentValue(env, "LOCALAPPDATA", platform), platform);
    if (localAppData) installLocations.push(paths.join(localAppData, "Programs", "OpenAI", "Codex", "bin", "codex.exe"));
    const appData = usableCliDirectory(cliEnvironmentValue(env, "APPDATA", platform), platform);
    if (appData) installLocations.push(paths.join(appData, "npm", "codex.cmd"));
  } else {
    if (installDir) installLocations.push(paths.join(installDir, "codex"));
    const home = usableCliDirectory(homeDir, platform);
    if (home) installLocations.push(paths.join(home, ".local", "bin", "codex"));
    installLocations.push("/opt/homebrew/bin/codex", "/usr/local/bin/codex");
  }
  return cliExecutableCandidates(
    discovery,
    platform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"],
    installLocations,
  );
}

async function isLauncherPackageRoot(root: string): Promise<boolean> {
  try {
    const manifest = join(root, "package.json");
    const parsed = JSON.parse(await fs.readFile(manifest, "utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null
      && (parsed as { name?: unknown }).name === LAUNCHER_PACKAGE_NAME;
  } catch (error) {
    if (isAbsentPath(error) || error instanceof SyntaxError) return false;
    throw error;
  }
}

// The npm package puts a script (POSIX) or a `.cmd` shim (Windows) on PATH that only starts the native program inside the package. Ave starts that
// program itself, so this is the package folder such a launcher at `candidate` belongs to, by its place alone; the full check reads the manifest.
async function launcherPackageRoot(candidate: string, platform: NodeJS.Platform): Promise<string | null> {
  const paths = cliPathApi(platform);
  if (platform === "win32") {
    return paths.basename(candidate).toLowerCase() === "codex.cmd"
      ? paths.join(paths.dirname(candidate), "node_modules", "@openai", "codex") : null;
  }
  let real: string;
  try {
    real = await fs.realpath(candidate);
  } catch (error) {
    if (isAbsentPath(error)) return null;
    throw error;
  }
  return paths.basename(real) === "codex.js" && paths.basename(paths.dirname(real)) === "bin"
    ? paths.dirname(paths.dirname(real)) : null;
}

// The native program an npm launcher would start, found the way the launcher looks for it: the platform package nested in or beside the launcher's
// package, or the launcher's own `vendor` directory.
async function launcherNativeExecutable(
  root: string,
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
): Promise<string | null> {
  const target = LAUNCHER_PLATFORM_TARGETS[platform]?.[arch];
  if (!target) return null;
  const paths = cliPathApi(platform);
  const executable = platformFor(platform).executableName("codex");
  const packageDir = target.packageName.split("/")[1]!;
  for (const location of [
    paths.join(root, "node_modules", "@openai", packageDir),
    paths.join(paths.dirname(root), packageDir),
    root,
  ]) {
    const native = await resolveRunnableFile(paths.join(location, "vendor", target.targetTriple, "bin", executable), platform, CODEX_WINDOWS_FILES);
    if (native) return native;
  }
  return null;
}

function invalidExecutable(message?: string): CodexUserRuntimeError {
  const error = new CodexUserRuntimeError("codex-runtime-invalid-executable");
  if (message) error.message = message;
  return error;
}

// The native program one found path stands for: the file itself, or the one an npm launcher starts. Null when nothing there can run; a launcher
// without its native program is an invalid executable.
export async function resolveCodexNativeExecutable(
  candidate: string,
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
): Promise<string | null> {
  if (!isStartableCliPath(candidate, platform, CODEX_WINDOWS_FILES)) return null;
  const root = await launcherPackageRoot(candidate, platform);
  if (!root) return resolveRunnableFile(candidate, platform, CODEX_WINDOWS_FILES);
  const native = await launcherNativeExecutable(root, platform, arch);
  if (!native) throw invalidExecutable();
  return native;
}

const VERSION_PATTERN = /^codex-cli (\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?\s*$/m;

// The `x.y.z[-pre]` version in `codex --version` output, or null.
export function parseCodexVersion(output: string): string | null {
  const match = VERSION_PATTERN.exec(output);
  if (!match) return null;
  return `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}${match[4] ?? ""}`;
}

// Disabled features the CLI's `features list` output does not name.
export function missingCodexFeatures(
  listing: string,
  required: readonly string[] = CODEX_DISABLED_FEATURES,
): string[] {
  const known = new Set<string>();
  for (const line of listing.split(/\r?\n/)) {
    const name = line.trim().split(/\s+/)[0];
    if (name) known.add(name);
  }
  return required.filter((feature) => !known.has(feature)).map((feature) => `feature ${feature}`);
}

interface CodexProbeResult {
  readonly code: number | null;
  readonly stdout: string;
}

export type CodexProbeRunner = (
  executable: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number },
) => Promise<CodexProbeResult>;

type SpawnProbe = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

// Run one bounded, shell-free probe command; stderr is discarded, never parsed.
function createCodexProbeRunner(
  spawn: SpawnProbe = (command, args, options) => spawnCodexNative(command, args, options, "codex-probe"),
): CodexProbeRunner {
  return (executable, args, options) => new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let bytes = 0;
    const chunks: Buffer[] = [];
    let child: ChildProcess;
    try {
      child = spawn(executable, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
    } catch (error) {
      rejectPromise(error);
      return;
    }
    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      outcome();
    };
    const fail = (reason: string) => {
      if (settled) return;
      const termination = forceKillManagedChildProcess(child, `codex probe ${reason}`);
      finish(() => {
        if (termination) void termination.then(() => rejectPromise(new Error(reason)));
        else rejectPromise(new Error(reason));
      });
    };
    const timer = setTimeout(() => fail("timeout"), options.timeoutMs);
    timer.unref();
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_PROBE_OUTPUT_BYTES) {
        fail("output-limit");
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.on("data", () => undefined);
    child.on("error", () => fail("spawn"));
    child.once("close", (code) => {
      finish(() => resolvePromise({ code, stdout: Buffer.concat(chunks).toString("utf8") }));
    });
  });
}

export interface CodexUserRuntimeLocatorOptions {
  // Ave's isolated account home; compatibility probes use a separate empty home.
  readonly runtimeHome: string;
  // Where earlier Ave versions kept private copies; only their removal still looks here.
  readonly runtimeDirectory: string;
  readonly sqliteHome: string;
  readonly workspaceDir: string;
  readonly runtimeTempDir: string;
  readonly run?: CodexProbeRunner;
  readonly platform?: NodeJS.Platform;
  readonly arch?: NodeJS.Architecture;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
}

// Finds the user's `codex`, checks it in full once and starts it where it is.
export class CodexUserRuntimeLocator {
  private readonly run: CodexProbeRunner;
  private readonly platform: NodeJS.Platform;
  private readonly arch: NodeJS.Architecture;
  private readonly env: NodeJS.ProcessEnv;
  private readonly installed: InstalledCliCheck<string>;
  private lastVersion: string | null = null;

  constructor(private readonly options: CodexUserRuntimeLocatorOptions) {
    this.run = options.run ?? createCodexProbeRunner();
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.env = options.env ?? process.env;
    const homeDir = options.homeDir ?? homedir();
    this.installed = new InstalledCliCheck<string>({
      candidates: () => codexExecutableCandidates({ platform: this.platform, env: this.env, homeDir }),
      resolve: (candidate) => resolveCodexNativeExecutable(candidate, this.platform, this.arch),
      admit: (cli) => this.admit(cli),
      qualify: (cli) => this.qualify(cli.executable),
      passed: () => removeCodexCopies(options.runtimeDirectory, this.platform),
      // The folders around the file can be put right without the file changing, so a refused location is looked at again.
      isVerdict: (error) => error instanceof CodexUserRuntimeError
        && error.code !== "codex-runtime-start-failed" && error.code !== "codex-runtime-unsafe-location",
    });
  }

  // The version the last probed binary reported, for the status projection.
  lastKnownVersion(): string | null {
    return this.lastVersion;
  }

  // The program Ave should start now, after its full check.
  async resolve(): Promise<CodexResolvedRuntime> {
    try {
      const found = await this.installed.current();
      if (!found) throw new CodexUserRuntimeError("codex-runtime-not-installed");
      this.lastVersion = found.checked;
      return { executable: found.executable, version: found.checked };
    } catch (error) {
      this.lastVersion = error instanceof CodexUserRuntimeError ? error.version : null;
      throw error instanceof CodexUserRuntimeError ? error : startFailed();
    }
  }

  // Before anything of the file runs: it and what it is started through are where only this account or the system can change them, and it is native.
  private async admit(cli: InstalledCli): Promise<void> {
    const root = await launcherPackageRoot(cli.candidate, this.platform);
    const trust = homebrewLocationTrust(cli, this.platform, CODEX_HOMEBREW);
    const paths = [cli.candidate, ...(root ? [join(root, "package.json"), cli.executable] : [])];
    try {
      await assertCodexLocations(paths.map((path) => ({ path, kind: "executable", routeKind: "native" })), trust);
      // The program starts this native companion from its own folder.
      await assertCodexCompanionLocation(cli.executable, this.platform, trust);
    } catch (error) {
      if (error instanceof CodexExecutableLocationError) throw unsafeLocation(error.message);
      throw error;
    }
    if (root && !await isLauncherPackageRoot(root)) throw invalidExecutable();
    const input = await openExecutableFile(cli.executable);
    try {
      if (!await isNativeExecutableFile(input, this.platform, this.arch)) throw invalidExecutable();
    } finally {
      await input.close();
    }
  }

  private async qualify(executable: string): Promise<string> {
    const workspaceDir = validateCodexRuntimeDirectory(this.options.workspaceDir, startFailed);
    const runtimeTempDir = validateCodexRuntimeDirectory(this.options.runtimeTempDir, startFailed);
    let probeRoot: string;
    try {
      await assertCodexPrivateRuntimeDirectory(runtimeTempDir, "native");
      probeRoot = await createPrivateTempDirectory(join(runtimeTempDir, "probe-"));
    } catch {
      throw startFailed();
    }
    try {
      await assertCodexPrivateRuntimeDirectory(probeRoot, "native");
      const runtimeHome = join(probeRoot, "home");
      const sqliteHome = join(probeRoot, "sqlite");
      const probeTempDir = join(probeRoot, "temp");
      const schemaDir = join(probeRoot, "schema");
      await createPrivateDirectories([runtimeHome, sqliteHome, probeTempDir, schemaDir]);
      await assertCodexLocations([runtimeHome, sqliteHome, probeTempDir, schemaDir].map((path) => ({
        path, kind: "private-directory", routeKind: "native",
      })));
      const env = sanitizedCodexConversationEnvironment(runtimeHome, sqliteHome, probeTempDir, this.env, this.platform);
      const probe = async (args: readonly string[]): Promise<string> => {
        let result: CodexProbeResult;
        try {
          result = await this.run(executable, args, { cwd: workspaceDir, env, timeoutMs: PROBE_TIMEOUT_MS });
        } catch {
          throw startFailed();
        }
        if (result.code !== 0) throw startFailed();
        return result.stdout;
      };

      const version = parseCodexVersion(await probe(["--version"]));
      if (!version) throw new CodexUserRuntimeError("codex-runtime-invalid-executable");
      if (!meetsMinimumCliVersion(version, CODEX_CLI_MINIMUM_VERSION)) {
        throw new CodexUserRuntimeError("codex-runtime-version-unsupported", version);
      }
      const missing = missingCodexFeatures(await probe(["features", "list"]));

      await probe(["app-server", "generate-json-schema", "--experimental", "--out", schemaDir]);
      const read = async (name: string): Promise<unknown> => {
        try {
          return JSON.parse(await fs.readFile(join(schemaDir, name), "utf8"));
        } catch {
          return null;
        }
      };
      missing.push(...missingCodexProtocolRequirements({
        clientRequest: await read(CODEX_SCHEMA_FILES.clientRequest),
        serverNotification: await read(CODEX_SCHEMA_FILES.serverNotification),
        serverRequest: await read(CODEX_SCHEMA_FILES.serverRequest),
      }));
      if (missing.length > 0) {
        throw new CodexUserRuntimeError("codex-runtime-incompatible", version, Object.freeze(missing));
      }
      return version;
    } catch (error) {
      if (error instanceof CodexUserRuntimeError) throw error;
      throw startFailed();
    } finally {
      await fs.rm(probeRoot, { recursive: true, force: true });
    }
  }
}

function startFailed(): CodexUserRuntimeError {
  return new CodexUserRuntimeError("codex-runtime-start-failed");
}

function unsafeLocation(message: string): CodexUserRuntimeError {
  const error = new CodexUserRuntimeError("codex-runtime-unsafe-location");
  error.message = message;
  return error;
}
