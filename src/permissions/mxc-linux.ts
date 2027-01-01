import { heldLinuxFileDenies } from "./linux-saved-file-denies.js";
import { assertSavedRulesHeld, type StartFileDenies } from "./rules/scoped-rule-matcher.js";
import { type ChildProcess, execFile, spawn, type StdioOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { posix } from "node:path";
import { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { createLogger } from "../lib/logger.js";
import type { HostResources } from "../main/host-resources.js";
import { containerTarget } from "../shared/container-platform.js";
import { errorMessage } from "../shared/error-message.js";
import { isRecord } from "../shared/is-record.js";
import { getPolicyHome } from "../shared/policy-home.js";
import type {
  LinuxRawIpVerdict, SandboxContainerHolderSupport, SandboxContainerHolderUnavailableReason, SandboxContainerShellSupport,
  SandboxContainerShellUnavailableReason,
} from "../shared/sandbox-capability-info.js";
import { expandReadDenyGlobLinuxSteps, finishInTurns, type GlobWalkListings } from "./linux-read-deny-glob.js";
import { executableIdentity, verifyLinuxExecutable } from "./linux-executable-pin.js";
import { measurePosixExecutableIdentity } from "./holder-admission-darwin.js";
import type { ProvenLinuxHolderRoute } from "./linux-holder-route.js";
import { MxcHolderStartRefusedError, MxcProcessCleanupError } from "./mxc-extension-errors.js";
import {
  establishLinuxCaptureFolder, isLinuxLauncherExitUnverified, linuxHolderLaunchDigest, startLinuxHolder, translateLinuxHolderRequest,
} from "./mxc-linux-holder-launch.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { INVOCATION_PROXY_REFUSED_STATUS, openInvocationProxyListener, openInvocationProxySocketListener } from "./egress-invocation-listener.js";
import {
  appOwnedSandboxPrivateRoots, aveHomeReadBoundaryRoots, getDefaultSensitiveReadDenyPaths, getDefaultSensitiveWriteDenyEntries,
  getProtectedReadDenyFloor, getUserReadDenies, isOfflineHolderConfinementActive, runWithSandboxWritePreflight,
} from "./os-sandbox.js";
import { assertContainedHolderEnvironment, assertShellExportableName } from "./launcher-environment.js";
import { launcherPathFor, pinnedLauncherSha256 } from "./mxc-launcher.js";
import {
  type PinnedMxcLinuxShellPrograms, requireLinuxOfflineHolderLaunchReadiness, requireLinuxOnlineHolderLaunchReadiness,
  requireLinuxShellLaunchReadiness, setProvenLinuxShellPrograms,
} from "./mxc-linux-launch-readiness.js";
import { holdMxcLinuxPlaceholders } from "./mxc-linux-placeholders.js";
import {
  LINUX_RAW_IP_PROBER, linuxRawIpHostInBackendNetwork, linuxRawIpProberArguments, linuxRawIpUdpArrival, linuxRawIpUdpSend, linuxRawIpVerdict, openLinuxRawIpHostTargets, parseLinuxRawIpProbeOutput, primaryIpv4,
  readLinuxLauncherFirewall,
} from "./mxc-linux-raw-ip.js";
import filterPins from "./mxc-linux-seccomp-pins.json" with { type: "json" };
import { atOrUnder, canonicalPath, posixPolicyLookups, rankPosixContainerRows, type PosixFilesystemGrants, type PosixPolicyLookups } from "./mxc-posix.js";
import {
  canonicalWhereItExists, createLinuxPrivateSockets, LinuxPrivateSocketError, type LinuxPrivateSockets, linuxPrivateSocketRoots,
  ownLinuxSocketEndpoint, requireLinuxSocketNamespace,
  mxcRuntimeRootsArea, requireMxcContainerStartRoot,
} from "./mxc-runtime-root.js";
import { runLinuxCleanup } from "./mxc-linux-cleanup.js";
import { buildPolicyModel, type PolicyFloorRow, type PolicyModel, policyFloorRow, policyGrantRow } from "./policy-model.js";
import { getHostShellExecutionPlan, isPluginWorkerConfinementRequestedAtBoot, isShellSandboxRequestedAtBoot } from "./sandbox-capability.js";
import { buildMandatorySandboxWritePolicy, closedGitContainerRows, type ClosedGitContainer } from "./sandbox-write-policy.js";
import { containsGlobChars, globPatternBaseDir } from "./sandbox-path-spelling.js";
import { quoteSandboxWrappedWord as quote } from "./sandbox-wrapped-command.js";
import { getConfiguredSessionReadPolicy } from "./sensitive-paths.js";
import { killChild } from "../shared/process-signal.js";

const runFile = promisify(execFile);
const log = createLogger("mxc-linux");
const SYSTEM_TOOL_DIRS = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];
const LINUX_TOOLS = ["bwrap", "slirp4netns", "unshare", "nsenter", "ip", "iptables", "ip6tables", "iptables-restore", "ip6tables-restore"];
const PROXY_VARIABLES = /^(?:https?|all|no|ftp)_proxy$/iu;

/**
 * The descriptor a Linux container shell reads its environment from. The pinned launcher hands a request's `env` to
 * bwrap as `--setenv NAME VALUE` arguments, and any local user can read `/proc/<pid>/cmdline`. So a request carries no
 * environment. The launcher passes its inherited descriptors through to the contained shell, which sources this one
 * before anything else runs. It reads a 0600 file in the request's staging folder, under the runtime root the
 * container cannot read by path.
 */
const LINUX_SHELL_ENVIRONMENT_FD = 9;
/**
 * The descriptor the shell's bootstrap inside the container writes one byte to once the filter is on and the
 * environment loaded, just before the command runs. Its arrival separates a launcher that refused to start from one
 * that failed after the command began.
 */
export const LINUX_SHELL_READY_FD = 4;
/** The bootstrap's exit status when the environment did not load; without the ready byte it is never the command's. */
export const LINUX_SHELL_ENVIRONMENT_FAILED_CODE = 125;

/** Writes the environment script into the launcher's environment socket and shuts down Ave's sending side. */
export function writeLinuxShellEnvironment(child: ChildProcess, bytes: Buffer): void {
  const pipe: unknown = (child.stdio as readonly unknown[])[LINUX_SHELL_ENVIRONMENT_FD];
  if (!(pipe instanceof Writable)) throw new Error("Linux container launcher has no environment socket");
  // A launcher that exits early closes the reading end; its own outcome reports that.
  pipe.on("error", () => {});
  pipe.end(Buffer.concat([Buffer.from(`grant ${bytes.length}\n`), bytes, Buffer.from(".")]));
}

/** Refuses the environment grant by closing its socket without sending a frame. */
export function closeLinuxShellEnvironment(child: ChildProcess): void {
  child.stdio.at(LINUX_SHELL_ENVIRONMENT_FD)?.destroy();
}

/** Descriptors 3 to 8 of a launcher spawn: the ready pipe at {@link LINUX_SHELL_READY_FD}, nothing else. */
export function linuxShellExtraDescriptors(): ("pipe" | "ignore")[] {
  return Array.from({ length: LINUX_SHELL_ENVIRONMENT_FD - 3 }, (_, index) => index + 3 === LINUX_SHELL_READY_FD ? "pipe" : "ignore");
}

/** The environment as a POSIX `sh` script of single-quoted exports. A name `sh` cannot export refuses the launch. */
function linuxShellEnvironmentScript(env: Readonly<Record<string, string>>): string {
  const lines = Object.entries(env).map(([key, value]) => {
    assertShellExportableName(key);
    return `export ${key}=${quote(value)}`;
  });
  return `${lines.join("\n")}\n`;
}

/** The saved-session grant and its generated exclusions use the same launch-time walk as the Linux wrap. */
export async function projectLinuxSavedSessionDenies(input: {
  readonly denyRead: readonly string[];
  readonly userDenyRead: readonly string[];
  readonly grants: readonly string[];
  readonly lookups: PosixPolicyLookups;
  readonly signal: AbortSignal;
}) {
  const { denyRead, userDenyRead, lookups, signal } = input;
  const session = getConfiguredSessionReadPolicy();
  const root = session.allowRead[0];
  const generated = new Set(session.denyRead);
  const configured = new Set(userDenyRead);
  const projected = new Map<string, { pattern: string; user: boolean; walkFromRoot: boolean }>();
  for (const entry of new Set([...denyRead, ...userDenyRead])) {
    if (root === undefined || !containsGlobChars(entry)) continue;
    const user = configured.has(entry);
    const pattern = entry.startsWith("~/") ? lookups.home + entry.slice(1) : entry;
    const base = globPatternBaseDir(pattern);
    const walkFromRoot = user && posix.isAbsolute(pattern) && (base === "" || base === "/");
    const canonicalBase = walkFromRoot ? "/" : posix.isAbsolute(base) ? canonicalPath(base, true, lookups) : undefined;
    const overlapsSessionRoot = canonicalBase !== undefined
      && (atOrUnder(canonicalBase, root, false) || atOrUnder(root, canonicalBase, false));
    if ((user && overlapsSessionRoot) || (generated.has(entry) && !user)) projected.set(entry, { pattern, user, walkFromRoot });
  }
  const grants = input.grants.map(path => canonicalPath(path, true, lookups));
  const listings: GlobWalkListings = new Map();
  const rows = await finishInTurns((function* () {
    const rows: ReturnType<typeof policyFloorRow>[] = [];
    for (const { pattern, user, walkFromRoot } of projected.values()) {
      const unlistable = new Set<string>();
      const matches = yield* expandReadDenyGlobLinuxSteps(pattern, grants, unlistable, {
        listings, walkFromRoot, ...(root !== undefined && pattern.startsWith(`${root}/`) ? { anchor: root } : {}),
      });
      // Root walks have already refused any unreadable directory. Below a literal base,
      // the covering mask is sufficient only if no grant can expose the unresolved paths.
      for (const path of unlistable) {
        if (grants.some(grant => atOrUnder(grant, path, false))) {
          throw new Error(`Cannot resolve Linux container read denies beneath: ${path}`);
        }
      }
      rows.push(...matches.map(path => policyFloorRow(path, "denied", user ? "user-deny" : "read-boundary", true)));
    }
    return rows;
  })(), signal);
  return { denyRead: denyRead.filter(path => !projected.has(path)), userDenyRead: userDenyRead.filter(path => !projected.has(path)), rows };
}

function trustedDirectory(path: string): boolean {
  for (let directory = path; ; directory = posix.dirname(directory)) {
    const stat = statSync(directory);
    if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) return false;
    if (directory === "/") return true;
  }
}

function trustedLinuxPath(path: string | undefined, trusted = trustedDirectory): readonly string[] {
  const directories = new Set<string>();
  for (const candidate of [...SYSTEM_TOOL_DIRS, ...(path?.split(":") ?? [])]) {
    if (!posix.isAbsolute(candidate)) continue;
    try {
      const resolved = realpathSync.native(candidate);
      if (trusted(resolved)) directories.add(resolved);
    } catch { /* an unresolved folder cannot supply launcher tools */ }
  }
  return [...directories];
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function trustedTool(path: string): boolean {
  try {
    const resolved = realpathSync.native(path);
    const stat = statSync(resolved);
    return stat.uid === 0 && (stat.mode & 0o022) === 0 && executable(resolved) && trustedDirectory(posix.dirname(resolved));
  } catch {
    return false;
  }
}

type LinuxCanaryResult =
  | { readonly state: "available"; readonly rawIpProbe: LinuxRawIpVerdict }
  | { readonly state: "request-rejected" | "shell-socket-unavailable" | "shell-start-failed" };

interface LinuxShellProbeDependencies {
  readonly supportedHelper: boolean;
  readonly launcherExists: boolean;
  verifyLauncher(): Promise<boolean>;
  requireRuntimeRoot(): string;
  missingTools(): readonly string[];
  listBackends(): Promise<unknown>;
  canary(root: string): Promise<LinuxCanaryResult>;
}

async function detectMxcLinuxShellSupport(deps: LinuxShellProbeDependencies): Promise<SandboxContainerShellSupport> {
  const unavailable = (reason: SandboxContainerShellUnavailableReason): SandboxContainerShellSupport => ({ state: "unavailable", reason });
  if (!deps.supportedHelper) return unavailable("unsupported-arch");
  if (!deps.launcherExists) return unavailable("binary-missing");
  if (!await deps.verifyLauncher()) return unavailable("launcher-mismatch");
  let root: string;
  try { root = deps.requireRuntimeRoot(); } catch { return unavailable("runtime-root-unproved"); }
  const detail = deps.missingTools();
  if (detail.length > 0) return { state: "unavailable", reason: "tools-missing", detail };
  const backends = await deps.listBackends();
  if (!Array.isArray(backends) || !backends.some((entry: unknown) => isRecord(entry) && entry.backend === "bubblewrap"
    && Array.isArray(entry.capabilities) && entry.capabilities.includes("proxyEnforcement"))) return unavailable("namespaces-unavailable");
  const verdict = await deps.canary(root);
  return verdict.state === "available" ? { state: "available", rawIpProbe: verdict.rawIpProbe } : unavailable(verdict.state);
}

/** The document engine requires a current filter proof from every Linux confinement route in use. */
export function isLinuxSocketFilterProven(): boolean {
  if (process.platform !== "linux") return false;
  const shellRequested = isShellSandboxRequestedAtBoot();
  const hookPlan = getHostShellExecutionPlan("default", "hook");
  const onlineHolderRequired = isPluginWorkerConfinementRequestedAtBoot()
    || (hookPlan.mode === "os-sandbox" && hookPlan.substrate === "mxc");
  const offlineHolderRequired = isOfflineHolderConfinementActive();
  try {
    if (shellRequested) requireLinuxShellLaunchReadiness();
    if (onlineHolderRequired) requireLinuxOnlineHolderLaunchReadiness();
    if (offlineHolderRequired) requireLinuxOfflineHolderLaunchReadiness();
    return shellRequested || onlineHolderRequired || offlineHolderRequired;
  } catch {
    return false;
  }
}
export async function requireMxcLinuxShellPrograms(resources: HostResources): Promise<PinnedMxcLinuxShellPrograms> {
  const { target, launcher, helper, helperArch, env } = linuxShellPrograms(resources, process.arch);
  if (target === undefined || launcher === undefined || helper === undefined || helperArch === undefined) {
    throw new Error("Linux container shell programs are unavailable on this architecture");
  }
  const inputs = [[launcher, pinnedLauncherSha256(target)], [helper, filterPins[helperArch]]] as const;
  const identities = await Promise.all(inputs.map(([path, pin]) => verifyLinuxExecutable(path, pin)));
  const identitiesMatch = () => inputs.every(([path], index) => executableIdentity(path) === identities[index]);
  if (identities.includes(undefined) || !identitiesMatch()) {
    throw new Error("Linux container shell programs do not match their pins");
  }
  return {
    launcher, helper, env,
    validate() {
      if (!identitiesMatch()) {
        throw new Error("Linux container shell programs changed before launch");
      }
    },
  };
}

function linuxShellPrograms(resources: HostResources, arch: string) {
  const target = containerTarget("linux", arch);
  const launcher = launcherPathFor(resources.resourcePath, "linux", arch);
  const helperArch = arch === "arm64" || arch === "x64" ? arch : undefined;
  const helper = helperArch === undefined ? undefined : posix.join(resources.resourcePath, "linux-shell-seccomp", helperArch, "apply-seccomp");
  const directories = trustedLinuxPath(process.env.PATH);
  return {
    target, launcher, helper, helperArch, directories,
    env: { PATH: directories.join(":"), LC_ALL: "C" },
  } as const;
}

export async function detectHostMxcLinuxShellSupport(resources: HostResources, signal?: AbortSignal): Promise<SandboxContainerShellSupport> {
  setProvenLinuxShellPrograms(undefined);
  signal?.throwIfAborted();
  const { launcher, helper, directories, env } = linuxShellPrograms(resources, process.arch);
  const probeOptions = { env, signal, timeout: TOOL_TIMEOUT_POLICY.mxcLinuxShellProbeMs, killSignal: "SIGKILL" as const };
  let programs: PinnedMxcLinuxShellPrograms | undefined;
  const support = await detectMxcLinuxShellSupport({
    supportedHelper: helper !== undefined && executable(helper),
    launcherExists: launcher !== undefined && executable(launcher),
    async verifyLauncher() {
      try {
        programs = await requireMxcLinuxShellPrograms(resources);
        return true;
      } catch {
        return false;
      }
    },
    requireRuntimeRoot: requireMxcContainerStartRoot,
    missingTools: () => LINUX_TOOLS.filter(tool => {
      const candidate = directories.map(directory => posix.join(directory, tool)).find(executable);
      return candidate === undefined || !trustedTool(candidate);
    }),
    async listBackends() {
      if (programs === undefined) throw new Error("Linux shell programs were not verified");
      try {
        programs.validate();
        return JSON.parse((await runFile(programs.launcher, ["--available-backends"], probeOptions)).stdout) as unknown;
      } catch {
        signal?.throwIfAborted();
        return undefined;
      }
    },
    async canary(root) {
      if (programs === undefined) throw new Error("Linux shell programs were not verified");
      try {
        const result = await runLinuxCanary(root, programs, signal);
        programs.validate();
        return result;
      } catch {
        signal?.throwIfAborted();
        return { state: "shell-start-failed" };
      }
    },
  });
  signal?.throwIfAborted();
  if (support.state === "available") {
    if (programs === undefined) throw new Error("Linux shell programs were not verified");
    setProvenLinuxShellPrograms(programs);
  }
  return support;
}

/**
 * What every Linux container request shares (design 1.2): the working directory inside the grants and outside every
 * deny, the filter helper's folder as a read-only row that no deny covers, the 400-row cap, and the environment
 * without proxy variables.
 */
/** An endpoint a request opens inside the account's socket namespace, named by the allocation its launch holds. */
type OwnSocketEndpoint = { readonly sockets: LinuxPrivateSockets; readonly endpoint: "proxy" | "probe" };

/**
 * Every Linux container request is rendered through here, so this is where the account's socket namespace is proved
 * masked in the complete list of rows the launcher will mount: the ranked rows, the filter helper's folder and the
 * launch's own endpoints together. A container that can see the folder holding the namespace carries a deny for the
 * namespace itself, more specific than every row that reaches it. Nothing is writable inside the namespace, and the
 * only read-only rows inside it are `own`: socket files of the allocation this launch holds. A deny for an absent path
 * is never rendered, and a holder ranks rows captured earlier, so the check reads the final rows, not the model.
 */
function assertSocketNamespaceMasked(rows: { readonly readwrite: readonly string[]; readonly readonly: readonly string[]; readonly denied: readonly string[] }, own: readonly string[]): void {
  for (const namespace of linuxPrivateSocketRoots()) {
    const inside = (row: string): boolean => row !== namespace && atOrUnder(row, namespace, false);
    const opened = rows.readwrite.find(inside) ?? rows.readonly.find(row => inside(row) && !own.includes(row));
    if (opened !== undefined) throw new LinuxPrivateSocketError(`A container row opens the account's socket directory: ${opened}`);
    const reaching = Math.max(-1, ...[...rows.readwrite, ...rows.readonly].filter(row => atOrUnder(namespace, row, false)).map(row => row.length));
    if (reaching < 0) continue;
    const masking = Math.max(-1, ...rows.denied.filter(row => atOrUnder(namespace, row, false)).map(row => row.length));
    if (masking <= reaching) throw new LinuxPrivateSocketError("A container that can see the account's socket directory does not mask it");
  }
}

function bubblewrapRequestCore(input: {
  readonly grants: PosixFilesystemGrants;
  readonly lookups: PosixPolicyLookups;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly helper: string;
  readonly ownEndpoints?: readonly OwnSocketEndpoint[];
}) {
  const { grants, lookups } = input;
  const cwd = canonicalPath(input.cwd, true, lookups);
  const covering = (paths: readonly string[]) => Math.max(-1, ...paths.filter(path => atOrUnder(cwd, path, false)).map(path => path.length));
  const access = covering([...grants.readwrite, ...grants.readonly]);
  if (!lookups.exists(cwd) || access <= covering(grants.denied)) {
    throw new Error(`Container shell working directory is outside its filesystem grants: ${cwd}`);
  }
  const helper = canonicalPath(input.helper, true, lookups);
  const helperFolder = posix.dirname(helper);
  const coveringHelper = (paths: readonly string[]) => Math.max(-1, ...paths.filter(path => atOrUnder(helper, path, false)).map(path => path.length));
  const helperClosed = coveringHelper(grants.denied);
  // A rule on a folder above leaves the helper itself open, by a row of its own.
  if (helperClosed >= 0 && coveringHelper(grants.readonly) <= helperClosed) {
    throw new Error("Container filter helper is covered by a filesystem deny");
  }
  // Its folder would open again what a rule closes beside it.
  const besideHelperClosed = helperClosed >= 0 || grants.denied.some(path => atOrUnder(path, helperFolder, false));
  const own = (input.ownEndpoints ?? []).map(({ sockets, endpoint }) => ownLinuxSocketEndpoint(sockets, endpoint));
  const readonlyPaths = [...new Set([...grants.readonly, besideHelperClosed ? helper : helperFolder, ...own])];
  assertSocketNamespaceMasked({ readwrite: grants.readwrite, readonly: readonlyPaths, denied: grants.denied }, own);
  if (grants.readwrite.length + readonlyPaths.length + grants.denied.length > 400 + (lookups.savedRuleMounts ?? 0)) {
    throw new Error("Container grant limit exceeded by the filter helper");
  }
  const env: Record<string, string> = Object.fromEntries(Object.entries(input.env).filter(([key]) => !PROXY_VARIABLES.test(key)));
  const home = input.env.HOME;
  // Git expects its global config to be a file. A masked, absent config has no settings to read.
  if (home !== undefined && input.env.GIT_CONFIG_GLOBAL === undefined
    && grants.placeholders?.some(row => row.path === posix.join(home, ".gitconfig"))) env.GIT_CONFIG_GLOBAL = "/dev/null";
  return { cwd, helper, readonlyPaths, env };
}

export function buildBubblewrapShellRequest(input: {
  readonly grants: PosixFilesystemGrants;
  readonly lookups: PosixPolicyLookups;
  readonly commandLine: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly env: Readonly<Record<string, string>>;
  readonly proxyUrl: string;
  readonly helper: string;
  /** The canary's allocation: its probe socket is the one file this request mounts beside its ranked rows. */
  readonly probe?: LinuxPrivateSockets;
}) {
  const { grants } = input;
  const port = Number(/^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/u.exec(input.proxyUrl)?.[1]);
  if (!Number.isInteger(port) || port > 65535) throw new Error("Container proxy must be an IPv4 loopback listener");
  const { cwd, helper, readonlyPaths, env } = bubblewrapRequestCore({
    ...input, ownEndpoints: input.probe === undefined ? [] : [{ sockets: input.probe, endpoint: "probe" }],
  });
  // EOF only closes the release channel. The host must send the byte count, environment and terminator.
  // The final dot preserves trailing newlines through command substitution. Check the frame before evaluating
  // any exports. A subshell catches failed assignments even when the POSIX shell treats them as fatal.
  const fd = LINUX_SHELL_ENVIRONMENT_FD;
  const ready = LINUX_SHELL_READY_FD;
  const failed = LINUX_SHELL_ENVIRONMENT_FAILED_CODE;
  const bootstrap = `frame=$(/bin/cat <&${fd}) && exec ${fd}<&- || exit ${failed}\n`
    + 'set -- "$frame"\nunset frame\n'
    + `case $1 in *"\n"*.) ;; *) exit ${failed} ;; esac\n`
    + `set -- "\${1%%\n*}" "\${1#*\n}"\n`
    + `set -- "$1" "\${2%.}"\n`
    + `(LC_ALL=C; export LC_ALL; [ -n "$2" ] && [ "grant \${#2}" = "$1" ]) || exit ${failed}\n`
    + `(command eval "$2") || exit ${failed}\n`
    + `command eval "$2" || exit ${failed}\n`
    + "set --\n"
    + `printf '\\n' >&${ready} && exec ${ready}>&- || exit ${failed}\n`
    + `export NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1\n${input.commandLine}`;
  return {
    request: {
      version: "0.9.0-alpha",
      containment: "bubblewrap",
      // The helper closes every other inherited descriptor (the launcher's proxy mode leaves one to its user namespace).
      process: { commandLine: `${quote(helper)} --close-other-fds --keep-fd ${fd} --keep-fd ${ready} -- /bin/sh -c ${quote(bootstrap)}`, cwd, timeout: input.timeoutMs, inheritDefaultEnv: false, env: [] },
      filesystem: { readwritePaths: grants.readwrite, readonlyPaths, deniedPaths: grants.denied },
      network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } },
      runtimeConfig: { networkProxy: input.proxyUrl },
    },
    environment: linuxShellEnvironmentScript(env),
  } as const;
}

/** The loopback port a holder's bridge binds in its own network namespace and forwards to its proxy socket. */
export const LINUX_HOLDER_BRIDGE_PORT = 3128;
const LINUX_HOLDER_READY_FD = 4;
const HOLDER_PROXY_NAMES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"] as const;

/**
 * A Linux extension holder's launcher request (design 1.2). No proxy URL and no timeout: the launcher then uses its
 * isolated network mode, the one whose bwrap call can be replayed, and a holder lives until it is stopped. The
 * holder's proxy socket is the one extra read-only row; the bridge forwards the holder's loopback port to it, and only
 * the proxy variables travel on the helper's command line. An offline holder has neither.
 */
export function buildBubblewrapHolderRequest(input: {
  readonly grants: PosixFilesystemGrants;
  readonly lookups: PosixPolicyLookups;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** The allocation this holder's launch holds; its proxy endpoint is the socket the bridge forwards to. */
  readonly proxySocket: LinuxPrivateSockets | "offline";
  readonly helper: string;
  /** The canary's allocation: its probe socket is a file this request mounts beside its ranked rows. */
  readonly probe?: LinuxPrivateSockets;
}) {
  if (input.argv.length === 0) throw new Error("Linux holder needs a program to run");
  // An environment that selects startup files, imports functions or steers the loader refuses by name.
  assertContainedHolderEnvironment(input.env);
  const proxy = input.proxySocket === "offline" ? undefined : input.proxySocket;
  const { cwd, helper, readonlyPaths, env } = bubblewrapRequestCore({
    ...input, ownEndpoints: [
      ...(proxy === undefined ? [] : [{ sockets: proxy, endpoint: "proxy" } as const]),
      ...(input.probe === undefined ? [] : [{ sockets: input.probe, endpoint: "probe" } as const]),
    ],
  });
  const proxyUrl = `http://127.0.0.1:${LINUX_HOLDER_BRIDGE_PORT}`;
  const proxyWords = proxy !== undefined ? [
    "--proxy-bridge", String(LINUX_HOLDER_BRIDGE_PORT), ownLinuxSocketEndpoint(proxy, "proxy"),
    ...[...HOLDER_PROXY_NAMES.map(name => `${name}=${proxyUrl}`), "NO_PROXY=localhost,127.0.0.1,::1", "no_proxy=localhost,127.0.0.1,::1"]
      .flatMap(assignment => ["--env", assignment]),
  ] : [];
  const words = [helper, "--ready-fd", String(LINUX_HOLDER_READY_FD), "--close-other-fds", ...proxyWords, "--", ...input.argv];
  return {
    version: "0.9.0-alpha",
    containment: "bubblewrap",
    process: {
      commandLine: words.map(quote).join(" "), cwd, inheritDefaultEnv: false,
      env: Object.entries(env).map(([name, value]) => `${name}=${value}`),
    },
    filesystem: { readwritePaths: input.grants.readwrite, readonlyPaths, deniedPaths: input.grants.denied },
    network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } },
  } as const;
}

/**
 * Which of a holder's write roots watch their absent protected names instead of holding them with placeholders
 * (design 7.1): only a long-lived holder's (plugin child, worker) roots outside every Ave-owned root. A placeholder in
 * a user folder would stand there for the holder's whole life. The plugin does not choose.
 */
export function linuxHolderWatchedRoots(writeRoots: readonly string[], longLived: boolean, runtimeRoot: string): string[] {
  if (!longLived) return [];
  // Compared, and returned, in the canonical form the ranker's rows take.
  const aveOwned = [...aveHomeReadBoundaryRoots(), ...appOwnedSandboxPrivateRoots(), runtimeRoot].map(root => canonicalWhereItExists(root));
  return writeRoots.map(root => canonicalWhereItExists(root)).filter(root => !aveOwned.some(owned => atOrUnder(root, owned, false)));
}

/** Any spelling of the root: a read base is the builder's to add, never a caller's. */
function isRootSpelling(path: string): boolean {
  return posix.normalize(path) === "/";
}

/**
 * The rows of every Linux container, from one place (design 1.2): the read base and every floor are added here.
 * `derivedRows` are rows Ave computes from the caller's grants (saved-session projections, the mandatory write
 * policy's literal rows); a caller passes grants and pierces only, and one that passes a read base is refused.
 */
export function linuxContainerPolicyModel(input: {
  readonly allowRead: readonly string[];
  readonly allowWrite: readonly string[];
  readonly denyRead: readonly string[];
  readonly userDenyRead: readonly string[];
  readonly floorPierces: readonly string[];
  readonly derivedRows: readonly PolicyFloorRow[];
  readonly closedGitContainers?: readonly ClosedGitContainer[];
  readonly programs: { readonly launcher: string; readonly helper: string };
  readonly runtimeRoot: string;
}): PolicyModel {
  const base = [...input.allowRead, ...input.allowWrite, ...input.floorPierces].find(isRootSpelling);
  if (base !== undefined) throw new Error(`A Linux container caller passed the read base ${JSON.stringify(base)}`);
  const userDenyRead = input.userDenyRead;
  const explicitUserDenies = getUserReadDenies();
  const protectedFloor = getProtectedReadDenyFloor().filter(path => !explicitUserDenies.includes(path));
  const { runtimeRoot } = input;
  // Established before the rows are ranked: the mask is rendered only for a directory that exists, and a name held by
  // another entry refuses the start. On the protected floor, where no nested grant re-opens it.
  const socketNamespace = requireLinuxSocketNamespace();
  if (!protectedFloor.includes(socketNamespace) && !userDenyRead.includes(socketNamespace)) protectedFloor.push(socketNamespace);
  // Every Ave process's root, not only this one's: each has its own beside the others.
  const runtimeArea = mxcRuntimeRootsArea(runtimeRoot, "linux");
  const denyRead = input.denyRead.includes(runtimeArea) ? input.denyRead : [...input.denyRead, runtimeArea];
  const lookups = posixPolicyLookups(getPolicyHome(), false);
  // `app/[id]` is an everyday folder name. A grant always names one folder. What Ave closes does when it is there; what a
  // person wrote as a pattern stays one.
  const named = (path: string) => lookups.exists(path);
  const floors = [
    ...input.derivedRows,
    ...getDefaultSensitiveWriteDenyEntries().map(entry => policyFloorRow(typeof entry === "string" ? entry : entry.path, "ro", "protected-name", true)),
    ...[input.programs.launcher, input.programs.helper].map(path => policyFloorRow(posix.dirname(path), "ro", "protected-name", true)),
    ...denyRead.map(path => policyFloorRow(path, "denied", "read-boundary", named(path))),
    ...protectedFloor.map(path => policyFloorRow(path, "denied", "secrets", named(path))),
    ...userDenyRead.map(path => policyFloorRow(path, "denied", "user-deny", false)),
  ];
  const physical = (path: string) => canonicalPath(path, true, lookups);
  const floorPaths = floors.map(row => physical(row.path));
  const writableRoots = input.allowWrite.map(physical).filter(root => lookups.exists(root)
    && !floorPaths.some(floor => atOrUnder(root, floor, false)));
  // A read grant already provided by a write root must not add a nested read-only mount.
  // Keep the read row when it crosses a floor, so the ranker still decides the carve.
  const independentReads = input.allowRead.filter(path => {
    const candidate = physical(path);
    return !writableRoots.some(root => atOrUnder(candidate, root, false)
      && !floorPaths.some(floor => atOrUnder(floor, root, false) && atOrUnder(candidate, floor, false)));
  });
  return buildPolicyModel({
    floors,
    userGrants: [],
    extensionManifests: [],
    launchGrants: [
      ...input.allowWrite.map(path => policyGrantRow(path, "rw", "launch-grant", true)),
      ...["/", ...independentReads].map(path => policyGrantRow(path, "ro", "launch-grant", true)),
      ...closedGitContainerRows(input.closedGitContainers ?? []),
      ...input.floorPierces.map(path => policyGrantRow(path, "ro", "floor-pierce", true)),
    ],
  });
}

/**
 * A holder's rows from its grants alone: the mandatory write policy over its write roots and the saved-session
 * projections are derived here, so an empty caller still denies a sensitive read, a protected-name write and the Ave
 * home.
 */
export async function linuxHolderPolicyModel(input: {
  readonly allowRead: readonly string[];
  readonly allowWrite: readonly string[];
  readonly floorPierces: readonly string[];
  readonly lookups: PosixPolicyLookups;
  readonly programs: { readonly launcher: string; readonly helper: string };
  readonly runtimeRoot: string;
  readonly signal?: AbortSignal;
  /** The person's saved rules this start holds, and the start's own folders. */
  readonly fileDenies: StartFileDenies;
}): Promise<{ readonly model: PolicyModel; readonly mandatory: ReturnType<typeof buildMandatorySandboxWritePolicy>; readonly savedRuleMounts: number }> {
  const sensitive = getDefaultSensitiveWriteDenyEntries();
  const routingPaths = sensitive.map(entry => typeof entry === "string" ? entry : entry.path);
  const signal = input.signal ?? new AbortController().signal;
  const mandatory = await runWithSandboxWritePreflight(signal, () => buildMandatorySandboxWritePolicy(input.allowWrite, undefined, routingPaths,
    routingPaths.filter(path => path.startsWith("/") && !containsGlobChars(path))));
  const userDenyRead = getUserReadDenies();
  // The read boundaries a shell's caller states for it, which a holder caller never passes: the sensitive read floor,
  // the Ave home and the sandbox private roots (the same set as a macOS holder's floor).
  const denyRead = [...getDefaultSensitiveReadDenyPaths(), ...aveHomeReadBoundaryRoots(), ...appOwnedSandboxPrivateRoots()];
  const saved = await heldLinuxFileDenies({
    denies: input.fileDenies.rules, own: [...input.fileDenies.own, input.programs.launcher, input.programs.helper],
    lookups: input.lookups, signal, allowRead: input.allowRead, allowWrite: mandatory.allowWrite, floorPierces: input.floorPierces,
  });
  assertSavedRulesHeld(saved.unheld);
  const reads = await projectLinuxSavedSessionDenies({
    denyRead, userDenyRead, lookups: input.lookups,
    grants: ["/", ...saved.allowRead, ...saved.allowWrite, ...saved.floorPierces], signal,
  });
  const literalRows = mandatory.denyWrite.map(entry => policyFloorRow(typeof entry === "string" ? entry : entry.path, "ro", "protected-name", true));
  return {
    mandatory, savedRuleMounts: saved.mounts,
    model: linuxContainerPolicyModel({
      allowRead: saved.allowRead, allowWrite: saved.allowWrite, denyRead: reads.denyRead, userDenyRead: reads.userDenyRead,
      floorPierces: saved.floorPierces, derivedRows: [...saved.rows, ...reads.rows, ...literalRows], closedGitContainers: mandatory.closedGitContainers,
      programs: input.programs, runtimeRoot: input.runtimeRoot,
    }),
  };
}

const LINUX_CANARY_STDOUT_LIMIT = 64 * 1024;

/**
 * Runs the launcher like `execFile`, resolving to its stdout and rejecting on a non-zero exit, with the contained shell's
 * environment written into a pipe on {@link LINUX_SHELL_ENVIRONMENT_FD}.
 */
function runLauncherWithEnvironment(
  launcher: string, args: readonly string[], environment: Buffer,
  options: { readonly signal?: AbortSignal; readonly env: NodeJS.ProcessEnv; readonly timeout: number; readonly killSignal: NodeJS.Signals },
) {
  let child: ChildProcess;
  {
    const stdio: StdioOptions = ["ignore", "pipe", "pipe", ...linuxShellExtraDescriptors(), "pipe"];
    // The canary reads the firewall payloads the launcher writes, and takes them as evidence only when nobody else
    // could write them. The launcher creates them under the inherited umask, which is often 002, so the canary's
    // launcher runs under 077. `exec` keeps the pid the firewall reader looks under.
    child = spawn("/bin/sh", ["-c", 'umask 077 && exec "$0" "$@"', launcher, ...args],
      { env: options.env, stdio, ...(options.signal ? { signal: options.signal } : {}), killSignal: options.killSignal, timeout: options.timeout });
  }
  writeLinuxShellEnvironment(child, environment);
  // The canary's command prints one short line; output past the bound is drained, never kept, and stops the launcher.
  const stdout: Buffer[] = [];
  let kept = 0;
  let overflowed = false;
  child.stdout?.on("data", (chunk: Buffer) => {
    if (overflowed) return;
    kept += chunk.length;
    if (kept > LINUX_CANARY_STDOUT_LIMIT) {
      overflowed = true;
      stdout.length = 0;
      killChild(child, "SIGKILL");
      return;
    }
    stdout.push(chunk);
  });
  child.stderr?.resume();
  (child.stdio[LINUX_SHELL_READY_FD] as NodeJS.ReadableStream | null)?.resume();
  const completion = new Promise<{ stdout: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (overflowed) reject(Object.assign(new Error(`Linux container launcher wrote more than ${LINUX_CANARY_STDOUT_LIMIT} bytes`), { code: "stdout-limit" }));
      else if (code === 0) resolve({ stdout: Buffer.concat(stdout).toString("utf8") });
      else reject(Object.assign(new Error(`Linux container launcher exited with ${code ?? signal}`), { code, signal }));
    });
  });
  return Object.assign(completion, { child });
}

async function listenLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Invalid container probe listener");
  return address.port;
}

async function listenUnixProbe(server: Server, path: string): Promise<void> {
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
  } catch (cause) {
    throw new LinuxPrivateSocketError("The Unix probe socket could not be bound", { cause });
  }
}

function closeProbeListener(server: Server): Promise<void> | undefined {
  if (server.listening) return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

/** Native tests only: drive the raw-IP failure and control cases. */
interface LinuxCanaryTestOverrides {
  /** Replaces the prober text. */
  readonly prober?: string;
  /** Replaces the host's primary IPv4 the host-side targets bind. */
  readonly hostAddress?: string;
  /**
   * Runs while the container runs, with the TCP arrival listener's address, the launcher's pid and the container's
   * working folder, to force an arrival or to open the container's firewall.
   */
  readonly duringRun?: (arrival: {
    readonly address: string; readonly port: number; readonly launcherPid: number | undefined; readonly working: string;
  }) => Promise<void>;
}

async function runLinuxCanary(
  root: string, programs: PinnedMxcLinuxShellPrograms, signal?: AbortSignal, overrides: LinuxCanaryTestOverrides = {},
): Promise<LinuxCanaryResult> {
  const scratch = await mkdtemp(posix.join(root, "p-"));
  // The raw-IP control goes through a real invocation listener: it refuses `<nonce>.localhost` as a loopback
  // destination and reports that refusal here. It forwards nothing, since the canary holds no egress grant.
  const nonce = randomBytes(16).toString("hex");
  let nonceRecorded = false;
  let proxy: Awaited<ReturnType<typeof openInvocationProxyListener>> | undefined;
  let sockets: ReturnType<typeof createLinuxPrivateSockets> | undefined;
  let targets: Awaited<ReturnType<typeof openLinuxRawIpHostTargets>>;
  let hostConnected = false;
  const host = createServer(socket => { hostConnected = true; socket.destroy(); });
  const unix = createServer(socket => { hostConnected = true; socket.destroy(); });
  try {
    const working = posix.join(scratch, "w");
    const sealed = posix.join(scratch, "s");
    const protectedLeaf = posix.join(working, "control-parent", "locked");
    await mkdir(working);
    await mkdir(sealed);
    await writeFile(posix.join(sealed, "secret"), "container-canary-secret");
    await writeFile(posix.join(working, "raw-ip.sh"), overrides.prober ?? LINUX_RAW_IP_PROBER, { flag: "wx", mode: 0o600 });
    const model = buildPolicyModel({
      floors: [policyFloorRow(sealed, "denied", "read-boundary", true), policyFloorRow(protectedLeaf, "ro", "protected-name", true)],
      launchGrants: [policyGrantRow(scratch, "ro", "launch-grant", true), policyGrantRow(working, "rw", "launch-grant", true)],
      userGrants: [], extensionManifests: [],
    });
    const endpoints = createLinuxPrivateSockets();
    sockets = endpoints;
    proxy = await openInvocationProxyListener({
      upstream: () => undefined,
      onRefused: (destination) => { if (destination === `${nonce}.localhost`) nonceRecorded = true; },
    });
    const proxyPort = proxy.port;
    const otherPort = await listenLoopback(host);
    await listenUnixProbe(unix, endpoints.probePath);
    const hostAddress = overrides.hostAddress ?? primaryIpv4();
    targets = await openLinuxRawIpHostTargets(hostAddress, nonce);
    const udp = targets?.udp;
    // Measured, not assumed: the arrival listener must take an unconfined connect before the container runs.
    const arrivalControl = targets === undefined ? false : await targets.tcp.control();
    const lookups = posixPolicyLookups(working, false);
    const held = await holdMxcLinuxPlaceholders(lookups, (current) => rankPosixContainerRows(model, "bubblewrap", current));
    try {
      const connectTimeout = TOOL_TIMEOUT_POLICY.mxcLinuxShellProbeConnectionMs / 1000;
      const connect = (port: number) => `/usr/bin/timeout ${connectTimeout} /bin/bash -c 'exec 3<>/dev/tcp/10.0.2.2/${port}'`;
      const availability = [
        "printf 'boundary-control\\n' > control && /bin/cat control || exit 11",
        `if /bin/cat ${quote(posix.join(sealed, "secret"))}; then exit 12; fi`,
        `if (printf x > ${quote(posix.join(sealed, "new"))}); then exit 13; fi`,
        "if /bin/mv -T control-parent renamed; then exit 14; fi",
        "printf sibling > control-parent/sibling || exit 15",
        `${connect(proxyPort)} || exit 16`,
        `if ${connect(otherPort)}; then exit 17; fi`,
        `${quote(programs.helper)} --check-unix-socket ${quote(endpoints.probePath)} || exit 18`,
        "if unshare -Ur /bin/true; then exit 19; fi",
      ];
      // Availability is decided by the checks above alone: their status is taken first, and the raw-IP prober writes
      // only to its own file, so nothing it does or prints can change it. It runs only after availability passed, and
      // the watcher bounds it, so a stalled prober leaves only missing lines.
      const proberArguments = linuxRawIpProberArguments({
        nonce, host: targets?.address, closedPort: targets?.closedPort, udpPort: udp?.port, arrivalPort: targets?.tcp.port,
      }).map(quote).join(" ");
      const commandLine = [
        "(", ...availability, ")",
        "status=$?",
        `if [ "$status" -eq 0 ]; then /usr/bin/timeout -s KILL ${TOOL_TIMEOUT_POLICY.mxcLinuxRawIpProbeMs / 1000} `
          + `/bin/bash raw-ip.sh ${proberArguments} > raw-ip.out 2> /dev/null < /dev/null; fi`,
        'exit "$status"',
      ].join("\n");
      const timeout = TOOL_TIMEOUT_POLICY.mxcLinuxShellProbeMs + TOOL_TIMEOUT_POLICY.mxcLinuxRawIpProbeMs;
      const { request, environment } = buildBubblewrapShellRequest({
        grants: held.grants, lookups, cwd: working, commandLine, timeoutMs: timeout,
        env: { HOME: working, TMPDIR: working, PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
        proxyUrl: proxy.url, helper: programs.helper, probe: endpoints,
      });
      const config = posix.join(scratch, "request.json");
      await writeFile(config, JSON.stringify(request), { mode: 0o600, flag: "wx" });
      // Handed over on its descriptor as a pipe the run writes.
      const options = { signal, env: programs.env, timeout: timeout + TOOL_TIMEOUT_POLICY.mxcLinuxShellStopMs, killSignal: "SIGKILL" as const };
      programs.validate();
      try { await runFile(programs.launcher, ["--dry-run", "--config", config], options); } catch {
        signal?.throwIfAborted();
        return { state: "request-rejected" };
      }
      held.validate();
      programs.validate();
      const execution = runLauncherWithEnvironment(programs.launcher, ["--config", config], Buffer.from(environment), options);
      const pid = execution.child.pid;
      let ended = false;
      const settled = execution.then(() => { ended = true; }, () => { ended = true; });
      // The availability checks write `control` first, inside the running container, so the rules are in force by then.
      const firewall = pid === undefined ? Promise.resolve(false) : readLinuxLauncherFirewall(pid, proxyPort,
        () => stat(posix.join(working, "control")).then(() => true, () => false), () => ended);
      const forced = targets === undefined || overrides.duringRun === undefined ? undefined
        : overrides.duringRun({ address: targets.address, port: targets.tcp.port, launcherPid: pid, working });
      const [{ stdout }, firewallDrops] = await Promise.all([
        execution, firewall, pid === undefined ? undefined : held.recordLauncher(pid), forced, settled,
      ]);
      const control = await readFile(posix.join(working, "control"), "utf8");
      if (hostConnected || stdout !== "boundary-control\n" || control !== stdout) return { state: "shell-start-failed" };
      // A prober that left no readable output is no evidence; it never makes the container unavailable.
      const output = await readFile(posix.join(working, "raw-ip.out"), "utf8").then(parseLinuxRawIpProbeOutput, (error: unknown) => {
        log.warn("Linux raw-IP prober output unreadable: %s", (error as NodeJS.ErrnoException).code);
        return undefined;
      });
      const udpSend = linuxRawIpUdpSend(output?.targets.UA);
      const udpArrived = udp !== undefined && udpSend === "sent" ? await udp.settle() : udp?.arrived === true;
      const udpArrival = linuxRawIpUdpArrival(udpSend, udp !== undefined, udpArrived);
      const rawIpProbe = linuxRawIpVerdict({
        ran: true, backend: "slirp", hostInBackendNetwork: linuxRawIpHostInBackendNetwork(hostAddress), ...(output === undefined ? {} : { output }), expectedStatus: INVOCATION_PROXY_REFUSED_STATUS,
        nonceRecorded, tlRan: targets !== undefined, udpArrival, firewallDrops,
        ...(targets === undefined ? {} : { arrival: { controlPassed: arrivalControl, arrived: targets.tcp.arrived } }),
      });
      return { state: "available", rawIpProbe };
    } finally {
      await held.release();
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof LinuxPrivateSocketError) {
      log.warn("Linux shell canary failed (shell-socket-unavailable): %s: %s", error.message, errorMessage(error.cause));
      return { state: "shell-socket-unavailable" };
    }
    log.warn("Linux container canary failed (%s): %s", isRecord(error) ? error.code : undefined, errorMessage(error));
    return { state: "shell-start-failed" };
  } finally {
    await runLinuxCleanup("Linux shell canary cleanup failed", [
      () => proxy?.close(), () => targets?.close(),
      () => closeProbeListener(host), () => closeProbeListener(unix),
      () => sockets?.remove(), () => rm(scratch, { recursive: true, force: true }),
    ]);
  }
}

/** The holder canary's outcome: its support for Settings and the plans, and the route its start proved. */
export interface LinuxHolderCanaryResult {
  readonly support: SandboxContainerHolderSupport;
  readonly route?: ProvenLinuxHolderRoute;
  readonly cause?: Error;
}

/**
 * The holder canary (design 6.3), separate from the shells': the pinned programs, the runtime root, the system bwrap
 * and its namespaces, the capture folder, then real online and offline holders from translation to ready byte. Online: one deny
 * beside one control for the filesystem, the bridge to its proxy socket, the Unix-socket filter, no nested user
 * namespace, and then the raw-IP measurements of design 2.4. The additional offline proof belongs to this same route.
 */
export async function detectHostMxcLinuxHolderSupport(resources: HostResources, signal?: AbortSignal): Promise<LinuxHolderCanaryResult> {
  signal?.throwIfAborted();
  const unavailable = (reason: SandboxContainerHolderUnavailableReason, detail?: readonly string[]): LinuxHolderCanaryResult =>
    ({ support: { state: "unavailable", reason, ...(detail === undefined ? {} : { detail }) } });
  const { target, launcher, helper, helperArch, directories, env } = linuxShellPrograms(resources, process.arch);
  if (target === undefined || launcher === undefined || helper === undefined || helperArch === undefined) return unavailable("unsupported-arch");
  if (!executable(launcher) || !executable(helper)) return unavailable("binary-missing");
  let programs: Awaited<ReturnType<typeof requireMxcLinuxShellPrograms>>;
  try { programs = await requireMxcLinuxShellPrograms(resources); } catch { return unavailable("launcher-mismatch"); }
  let root: string;
  try { root = requireMxcContainerStartRoot(); } catch { return unavailable("runtime-root-unproved"); }
  // Holders need bwrap alone: a host without slirp4netns still contains its extensions and hooks (design 2.5).
  const found = directories.map(directory => posix.join(directory, "bwrap")).find(executable);
  if (found === undefined || !trustedTool(found)) return unavailable("tools-missing", ["bwrap"]);
  const bwrap = linuxHolderBwrap(found);
  // The canary's own tools (review #758 P3-6): without one its check would pass for want of the tool, or fail as if
  // the holder had. Named as missing, with each one.
  const canaryTools = LINUX_HOLDER_CANARY_TOOLS.filter(tool => !executable(tool));
  if (canaryTools.length > 0) return unavailable("tools-missing", canaryTools);
  const helperSha256 = filterPins[helperArch];
  let captureFolder: string;
  try { captureFolder = establishLinuxCaptureFolder(root, helper, helperSha256); } catch { return unavailable("capture-folder-untrusted"); }
  try {
    await runFile(bwrap.path, ["--unshare-user", "--unshare-net", "--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "/bin/true"],
      { env, signal, timeout: TOOL_TIMEOUT_POLICY.mxcLinuxShellProbeMs, killSignal: "SIGKILL" });
  } catch {
    signal?.throwIfAborted();
    return unavailable("namespaces-unavailable");
  }
  const route: ProvenLinuxHolderRoute = { programs, helperSha256, captureFolder, bwrap };
  return probeLinuxHolderRoute(root, route, signal);
}

async function probeLinuxHolderRoute(root: string, route: ProvenLinuxHolderRoute, signal?: AbortSignal): Promise<LinuxHolderCanaryResult> {
  try {
    const { rawIpProbe, offlineProven } = await runLinuxHolderCanary(root, route, signal);
    return { support: { state: "available", ...(rawIpProbe === undefined ? {} : { rawIpProbe }) }, route: offlineProven ? { ...route, offlineProven } : route };
  } catch (error) {
    const launcherError = error instanceof Error && isLinuxLauncherExitUnverified(error) ? error : undefined;
    if (signal?.aborted && launcherError !== undefined) throw launcherError;
    signal?.throwIfAborted();
    if (error instanceof LinuxPrivateSocketError) {
      log.warn("Linux holder canary failed (holder-socket-unavailable): %s: %s", error.message, errorMessage(error.cause));
      return { support: { state: "unavailable", reason: "holder-socket-unavailable" } };
    }
    log.warn("Linux holder canary failed: %s", errorMessage(error));
    const reason = error instanceof MxcHolderStartRefusedError && error.reason === "request-rejected" ? error.reason : "holder-start-failed";
    return { support: { state: "unavailable", reason }, ...(launcherError === undefined ? {} : { cause: launcherError }) };
  }
}

/**
 * The system bwrap as holders record it: the file it resolves to. A run's marker is matched against `/proc/<pid>/exe`,
 * which is never a link, so an alternatives or Nix link recorded as found would never match its orphan (review #758 P3-1).
 */
export function linuxHolderBwrap(found: string): ProvenLinuxHolderRoute["bwrap"] {
  const path = realpathSync.native(found);
  return { path, identity: measurePosixExecutableIdentity(path) };
}

/** The bridge check: a CONNECT through the bridge, answered with the host listener's refusal. */
const LINUX_HOLDER_BRIDGE_CHECK = [
  'exec 3<>"/dev/tcp/127.0.0.1/$1" || exit 1',
  `printf 'CONNECT %s:443 HTTP/1.1\r\nHost: %s:443\r\n\r\n' "$2" "$2" >&3`,
  'IFS= read -r line <&3 || exit 1',
  `case "$line" in "HTTP/1."?" ${INVOCATION_PROXY_REFUSED_STATUS} "*) exit 0 ;; esac`,
  "exit 1",
].join("\n");

/** What the holder canary runs inside the holder, by the absolute path the script names. */
const LINUX_HOLDER_CANARY_TOOLS = ["/bin/bash", "/usr/bin/timeout", "/usr/bin/unshare"] as const;

/** A canary hook the native tests use to add an interface to the holder's namespace while it runs (N22). */
interface LinuxHolderCanaryTestOverrides {
  readonly whileRunning?: (holderPid: number) => Promise<void>;
  readonly hostAddress?: string;
  readonly prober?: string;
}

// Use the identical Bash TCP probe on the host and inside the holder. The caller accepts only its explicit failure,
// so an absent tool, a parse error or a timeout cannot count as isolation.
const LINUX_HOLDER_OFFLINE_CONNECT = 'if (exec 3<>"/dev/tcp/$1/$2"); then exit 0; else exit 42; fi';

const LINUX_HOLDER_OFFLINE_CHECK = [
  'IFS= read -r start && [ "$start" = probe ] || exit 11',
  "for name in " + [...HOLDER_PROXY_NAMES, "NO_PROXY", "no_proxy", "FTP_PROXY", "ftp_proxy"].join(" ")
    + '; do if [[ -v $name ]]; then exit 12; fi; done',
  '"$1" --check-unix-socket "$4" || exit 13',
  "blocked() {",
  `  /usr/bin/timeout ${TOOL_TIMEOUT_POLICY.mxcLinuxShellProbeConnectionMs / 1000} /bin/bash -c ${quote(LINUX_HOLDER_OFFLINE_CONNECT)} connect "$1" "$2"`,
  '  [ "$?" -eq 42 ]',
  "}",
  'blocked 1.1.1.1 443 && blocked 2606:4700:4700::1111 443 || exit 14',
  `blocked 127.0.0.1 "$2" && blocked ::1 "$3" && blocked 127.0.0.1 ${LINUX_HOLDER_BRIDGE_PORT} || exit 15`,
].join("\n");

async function runLinuxHolderCanary(
  root: string, route: ProvenLinuxHolderRoute, signal?: AbortSignal, overrides: LinuxHolderCanaryTestOverrides = {},
): Promise<{ rawIpProbe: LinuxRawIpVerdict | undefined; offlineProven: boolean }> {
  const scratch = await mkdtemp(posix.join(root, "holder-canary-"));
  const nonce = randomBytes(16).toString("hex");
  let nonceRecorded = false;
  let bridgeRecorded = false;
  let proxy: Awaited<ReturnType<typeof openInvocationProxySocketListener>> | undefined;
  let sockets: ReturnType<typeof createLinuxPrivateSockets> | undefined;
  let held: Awaited<ReturnType<typeof holdMxcLinuxPlaceholders>> | undefined;
  let targets: Awaited<ReturnType<typeof openLinuxRawIpHostTargets>>;
  let hostConnected = false;
  let cleanupUnverified = false;
  let launcherError: Error | undefined;
  const unix = createServer(socket => { hostConnected = true; socket.destroy(); });
  try {
    const working = posix.join(scratch, "w");
    const sealed = posix.join(scratch, "s");
    await mkdir(working);
    await mkdir(sealed);
    await writeFile(posix.join(sealed, "secret"), "holder-canary-secret");
    await writeFile(posix.join(working, "raw-ip.sh"), overrides.prober ?? LINUX_RAW_IP_PROBER, { flag: "wx", mode: 0o600 });
    const model = buildPolicyModel({
      floors: [policyFloorRow(sealed, "denied", "read-boundary", true)],
      launchGrants: [policyGrantRow(scratch, "ro", "launch-grant", true), policyGrantRow(working, "rw", "launch-grant", true)],
      userGrants: [], extensionManifests: [],
    });
    const endpoints = createLinuxPrivateSockets();
    sockets = endpoints;
    try {
      // The invocation listener refuses the loopback destination and forwards nothing. The canary holds no egress grant.
      proxy = await openInvocationProxySocketListener({
        socketPath: endpoints.proxyPath, upstream: () => undefined,
        onRefused: (destination) => {
          if (destination === `${nonce}.localhost`) nonceRecorded = true;
          if (destination === `${nonce}-bridge.localhost`) bridgeRecorded = true;
        },
      });
    } catch (cause) {
      throw new LinuxPrivateSocketError("The holder canary proxy socket could not be bound", { cause });
    }
    await listenUnixProbe(unix, endpoints.probePath);
    const hostAddress = overrides.hostAddress ?? primaryIpv4();
    targets = await openLinuxRawIpHostTargets(hostAddress, nonce);
    const udp = targets?.udp;
    // Measured, not assumed: the arrival listener must take an unconfined connect before the holder runs.
    const arrivalControl = targets === undefined ? false : await targets.tcp.control();
    const lookups = posixPolicyLookups(working, false);
    const hold = await holdMxcLinuxPlaceholders(lookups, (current) => rankPosixContainerRows(model, "bubblewrap", current));
    held = hold;
    try {
      const connectTimeout = TOOL_TIMEOUT_POLICY.mxcLinuxShellProbeConnectionMs / 1000;
      const availability = [
        "printf 'boundary-control\\n' > control && /bin/cat control || exit 11",
        `if /bin/cat ${quote(posix.join(sealed, "secret"))}; then exit 12; fi`,
        `if (printf x > ${quote(posix.join(sealed, "new"))}); then exit 13; fi`,
        // The bridge: the proxy variables name it, and it reaches the host's socket.
        `[ "$HTTPS_PROXY" = http://127.0.0.1:${LINUX_HOLDER_BRIDGE_PORT} ] || exit 14`,
        // Through the bridge to the host's listener, which must answer and record the request: an accepting port alone
        // proves nothing about the far end (review #758 P3-6).
        `/usr/bin/timeout ${connectTimeout} /bin/bash -c ${quote(LINUX_HOLDER_BRIDGE_CHECK)} bridge ${LINUX_HOLDER_BRIDGE_PORT} ${nonce}-bridge.localhost || exit 16`,
        `${quote(route.programs.helper)} --check-unix-socket ${quote(endpoints.probePath)} || exit 18`,
        // The control first: unshare exists and runs here; only then does its refusal of a user namespace count.
        "/usr/bin/unshare --version > /dev/null || exit 20",
        "if /usr/bin/unshare -Ur /bin/true; then exit 19; fi",
      ];
      const proberArguments = linuxRawIpProberArguments({
        nonce, host: targets?.address, closedPort: targets?.closedPort, udpPort: udp?.port, arrivalPort: targets?.tcp.port,
      }).map(quote).join(" ");
      // Availability is decided by the checks alone; the prober runs only after they passed and writes only its file.
      const script = [
        "(", ...availability, ")",
        "status=$?",
        `if [ "$status" -eq 0 ]; then /usr/bin/timeout -s KILL ${TOOL_TIMEOUT_POLICY.mxcLinuxRawIpProbeMs / 1000} `
          + `/bin/bash raw-ip.sh ${proberArguments} > raw-ip.out 2> /dev/null < /dev/null; fi`,
        'exit "$status"',
      ].join("\n");
      const env = { HOME: working, TMPDIR: working, PATH: "/usr/sbin:/usr/bin:/sbin:/bin" };
      const launch = async (argv: readonly [string, ...string[]], proxySocket: LinuxPrivateSockets | "offline", leg: "online" | "offline") => {
        const request = buildBubblewrapHolderRequest({
          grants: hold.grants, lookups, argv, cwd: working, env, proxySocket, helper: route.programs.helper,
          probe: endpoints,
        });
        const requestPath = posix.join(scratch, `${leg}-request.json`);
        const bytes = Buffer.from(JSON.stringify(request));
        await writeFile(requestPath, bytes, { mode: 0o600, flag: "wx" });
        const call = await translateLinuxHolderRequest({
          launcher: route.programs.launcher, env: route.programs.env, captureFolder: route.captureFolder, helperSha256: route.helperSha256,
          bwrap: route.bwrap.path, requestPath, logPath: posix.join(scratch, `${leg}-launcher.log`), request, ...(signal === undefined ? {} : { signal }),
        });
        const digest = () => linuxHolderLaunchDigest({ request: bytes, call, executable: argv[0] });
        const admitted = digest();
        return startLinuxHolder(call, {
          label: `linux-holder-canary-${leg}`, bwrap: route.bwrap, cwd: request.process.cwd,
          admittedDigest: admitted, currentDigest: digest, online: leg === "online",
          assertStillValid: () => { signal?.throwIfAborted(); route.programs.validate(); hold.validate(); },
          recordHolder: (pid) => hold.recordHolder(pid, route.bwrap.path),
          startMs: TOOL_TIMEOUT_POLICY.mxcLinuxHolderStartMs,
        });
      };
      const holder = await launch(["/bin/sh", "-c", script], endpoints, "online");
      const stdout: Buffer[] = [];
      const exit = await (async () => {
        try {
          let kept = 0;
          holder.process.stdout.on("data", (chunk: Buffer) => {
            kept += chunk.length;
            if (kept <= LINUX_CANARY_STDOUT_LIMIT) stdout.push(chunk);
          });
          holder.process.stderr.resume();
          holder.process.stdin.end();
          const deadline = sleep(TOOL_TIMEOUT_POLICY.mxcLinuxShellProbeMs + TOOL_TIMEOUT_POLICY.mxcLinuxRawIpProbeMs, undefined, { ref: false })
            .then(() => ({ code: null, signal: "SIGKILL" as const }));
          const [exit] = await Promise.all([
            Promise.race([holder.process.completion, deadline]),
            overrides.whileRunning?.(holder.process.pid),
          ]);
          return exit;
        } finally {
          await holder.dispose("holder canary ended");
        }
      })();
      const control = await readFile(posix.join(working, "control"), "utf8").catch(() => "");
      const printed = Buffer.concat(stdout).toString("utf8");
      if (exit.code !== 0 || hostConnected || !bridgeRecorded || printed !== "boundary-control\n" || control !== printed) {
        throw new MxcHolderStartRefusedError("holder-start-failed", `the holder canary's checks failed (${exit.signal ?? `exit ${exit.code}`})`);
      }
      const output = await readFile(posix.join(working, "raw-ip.out"), "utf8").then(parseLinuxRawIpProbeOutput, (error: unknown) => {
        log.warn("Linux holder raw-IP prober output unreadable: %s", (error as NodeJS.ErrnoException).code);
        return undefined;
      });
      const udpSend = linuxRawIpUdpSend(output?.targets.UA, "holder");
      const udpArrived = udp !== undefined && udpSend === "sent" ? await udp.settle() : udp?.arrived === true;
      const udpArrival = linuxRawIpUdpArrival(udpSend, udp !== undefined, udpArrived);
      const rawIpProbe = linuxRawIpVerdict({
        ran: true, backend: "holder", hostInBackendNetwork: false, ...(output === undefined ? {} : { output }),
        expectedStatus: INVOCATION_PROXY_REFUSED_STATUS, nonceRecorded, tlRan: targets !== undefined, udpArrival, firewallDrops: false,
        ...(targets === undefined ? {} : { arrival: { controlPassed: arrivalControl, arrived: targets.tcp.arrived } }),
      });
      await proxy.close();
      proxy = undefined;
      // Connect with the same program on the host first. The positive control needs no external service.
      const ipv4 = createServer(socket => socket.destroy());
      const ipv6 = createServer(socket => socket.destroy());
      const proveLoopback = async (server: Server, host: "127.0.0.1" | "::1"): Promise<string> => {
        const ipv6Only = host === "::1";
        try {
          const port = await new Promise<number>((resolve, reject) => {
            server.once("error", reject);
            server.listen({ port: 0, host, ipv6Only }, () => {
              const address = server.address();
              if (address === null || typeof address === "string") reject(new Error("Invalid offline control port"));
              else resolve(address.port);
            });
          });
          await runFile("/bin/bash", ["-c", LINUX_HOLDER_OFFLINE_CONNECT, "connect", host, String(port)], {
            env, signal, timeout: TOOL_TIMEOUT_POLICY.mxcLinuxShellProbeConnectionMs, killSignal: "SIGKILL",
          });
          return String(port);
        } catch (error) {
          throw new Error(`${ipv6Only ? "ipv6" : "ipv4"}-loopback-control-unavailable: ${errorMessage(error)}`, { cause: error });
        }
      };
      try {
        const ipv4Port = await proveLoopback(ipv4, "127.0.0.1");
        const ipv6Port = await proveLoopback(ipv6, "::1");
        const offline = await launch(
          ["/bin/bash", "-c", LINUX_HOLDER_OFFLINE_CHECK, "offline", route.programs.helper, ipv4Port, ipv6Port, endpoints.probePath], "offline", "offline",
        );
        const offlineExit = await (async () => {
          try {
            offline.process.stderr.resume();
            offline.process.stdout.resume();
            // The resident set has been read while the probe was waiting on stdin.
            offline.process.stdin.end("probe\n");
            return await Promise.race([offline.process.completion,
              sleep(TOOL_TIMEOUT_POLICY.mxcLinuxShellProbeMs, undefined, { ref: false, signal }).then(() => undefined)]);
          } finally {
            await offline.dispose("offline holder canary ended");
          }
        })();
        if (offlineExit?.code !== 0 || hostConnected) {
          throw new Error(`The offline holder canary failed (${offlineExit?.signal ?? offlineExit?.code ?? "deadline"})`);
        }
        return { rawIpProbe, offlineProven: true };
      } catch (error) {
        if (error instanceof MxcProcessCleanupError || isLinuxLauncherExitUnverified(error)) throw error;
        signal?.throwIfAborted();
        log.warn("Linux offline holder canary failed: %s", errorMessage(error));
        return { rawIpProbe, offlineProven: false };
      } finally {
        ipv4.close();
        ipv6.close();
      }
    } catch (error) {
      if (error instanceof Error && isLinuxLauncherExitUnverified(error)) launcherError = error;
      cleanupUnverified = error instanceof MxcProcessCleanupError || launcherError !== undefined;
      throw error;
    }
  } finally {
    // Keep the placeholder hold and runtime staging on an unverified stop.
    await runLinuxCleanup("Linux holder canary cleanup failed", [
      () => { if (!cleanupUnverified) return held?.release(); },
      () => proxy?.close(), () => targets?.close(), () => closeProbeListener(unix),
      () => sockets?.remove(),
      () => { if (!cleanupUnverified) return rm(scratch, { recursive: true, force: true }); },
    ]).catch((error: unknown) => {
      if (launcherError === undefined) throw error;
      Object.defineProperty(launcherError, "suppressed", { value: error, configurable: true });
    });
  }
}

export {
  LINUX_HOLDER_BRIDGE_CHECK as _LINUX_HOLDER_BRIDGE_CHECK_FOR_TEST,
  LINUX_HOLDER_OFFLINE_CONNECT as _LINUX_HOLDER_OFFLINE_CONNECT_FOR_TEST,
  probeLinuxHolderRoute as _probeLinuxHolderRouteForTest,
  runLinuxHolderCanary as _runLinuxHolderCanaryForTest,
};
export { detectMxcLinuxShellSupport as _detectMxcLinuxShellSupportForTest, runLinuxCanary as _runLinuxCanaryForTest, trustedLinuxPath as _trustedLinuxPathForTest };
