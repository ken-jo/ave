import { commitWindowsExtensionStart } from "./windows-extension-start-integrity.js";

import { provenLinuxHolderRoute } from "./linux-holder-route.js";
import { MxcExtensionReadinessRefusedError, MxcNativeEntryRequiredError, MxcProcessContractError, WorkerTransportUnsupportedError } from "./mxc-extension-errors.js";
import { assertMxcExtensionFilesystemOwnership, type MxcExtensionFilesystemOwnership } from "./mxc-filesystem-ownership.js";
import { linuxPrivateSocketRoots, mxcRuntimeRootFloorPath } from "./mxc-runtime-root.js";
import { assertWriteGrantsOutsideConfinementState, declaredConfinementStatePaths } from "./confinement-state-paths.js";
import { liveSandboxProcessHomes } from "./sandbox-home-registry.js";
import { buildPolicyModel, policyFloorRow, policyGrantRow, requiredWriteDenyRow, userDenyCoversPierce, userDenyMayCoverPierce, type PolicyFloorRow, type PolicyModel } from "./policy-model.js";
import { pathEntryWriteFloorRow, toSandboxFilesystemLists } from "./sandbox-policy-lists.js";
import { isMxcReadPattern } from "./mxc-windows.js";
import { PluginDirectoryReadGrantError } from "./plugin-directory-read-grant-types.js";
import { isContainerHolderRouteEnabled, isContainerShellRouteEnabled } from "../shared/container-platform.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { hostScriptWriteDenyPaths } from "../main/host-script-runtime.js";
import { containsGlobChars, containsGlobCharsWin, expandWindowsEnvRefs, isUncPath, normalizePathForSandbox, stripExtendedPathPrefix, toForwardSlashes } from "./sandbox-path-spelling.js";
import { checkedWindowsGrantPaths, existingWindowsGrants, expandWindowsGrantRequests, pinWindowsFilesystemConfig, pinWindowsGrantRequests, windowsPinnedPaths, windowsRuntimeGrants, type WindowsGrantRequests } from "./windows-stamp-targets.js";
import { windowsGrantBase, type ExpandedWindowsGrant } from "./windows-grant-targets.js";
import { classifyWindowsSpelling } from "../shared/windows-paths/spelling.js";
import { admittedWindowsEntry, assertWindowsAclPolicyBudget, expandWindowsAclDenyLists, expandWindowsFsPaths, isAdmittedWindowsEntry, WindowsSandboxError, type WindowsAdmission } from "./windows-fs-policy.js";
import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getConfiguredHostResources } from "../main/host-resources.js";
import { type AveHomeBoundarySnapshot, currentAveHomeBoundarySnapshot, inAveHomeBoundarySnapshot } from "./ave-home-boundary-snapshot.js";
import { EOL, homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { foldPath, isWindowsPathAtOrUnder } from "../shared/windows-paths/containment.js";
import { verifyBootPins } from "./windows-boot-pins.js";
import { admitWindowsReparse, pinWindowsBootPaths, pinWindowsPaths, type WindowsPathFacts } from "../shared/windows-path-facts.js";
import { isHomeAnchor, policyHomeAnchors } from "../shared/policy-home.js";
import { aveHome, assertAveHomePrivacyForConfinement, getAveHomePrivacyFailure, isAveHomePrivacyApprovable, AVE_HOME_BOUNDARY_UNVERIFIED_ERROR_CODE } from "../shared/ave-home.js";
import {
  ExtensionStartConsentRequiredError, isExtensionStartConsentRequired, presentExtensionStartConsent,
  type ExtensionStartPresentation, type ExtensionStartRecheck,
} from "./extension-start-consent.js";
import { agentPluginDataRoot } from "../marketplace/content/agent-plugin-data.js";
import { AVE_HOME_ISOLATION_GUARD_ACTIVE, checkSandboxStampTargets, testSandboxPrivateBase } from "../shared/ave-home-test-guard.js";
import { expandLeadingTilde, leadingTildeHome } from "../shared/home-tilde.js";
import { projectLocalWindowsFilesystemPath, relativeNativePath, tryNativeRealpath } from "../shared/shell-filesystem-path.js";
import { admitLocalPath, admitLocalRoute, assertLocalityDecisionUsable, localFs, matcherMemo, rethrowLocalityFailure, withInspectedLocalRoute, withLocalityDecision } from "../shared/local-path-io.js";
import { getWindowsPathFactsWorkerEntry } from "../shared/windows-boot-path-facts.js";
import { admitObligations, prepareSandboxDenies, consumeObligations, type ObligationRequest, type ObligationSource, POSIX_CRON_DENIES, posixOnlyDenyPaths, requireEnforceable, windowsObligationsApply } from "./admitted-obligation.js";
import { compileGlobMatcher } from "../lib/glob-matcher.js";
import { llmRouteBaseUrls } from "../shared/llm-vendor-defaults.js";
import type { WindowsDependencyWorker } from "./sealed-dependency-worker.js";
import { isAveHomeReadReallowed } from "./ave-home-read-boundary.js";
import { isBoundStageWorkspacePath } from "./stage-workspace-binding.js";
import { unattendedShellProfileOf } from "./unattended-lane-registry.js";
import { canonicalizePathForMatch, caseFoldForMatch, createPathCanonicalizer, foldCanonicalPathSeparators, getConfiguredSessionReadPolicy, getRuntimeSensitiveKeyPaths, MAX_WALK_UP, resolvePathForPolicy, SENSITIVE_PATH_ENTRIES, sensitiveEntryOnSandboxFloor } from "./sensitive-paths.js";
import { tailnetListenerPorts, TAILNET_LOOPBACK_DESTINATION } from "../shared/tailnet-listener-port.js";
import { createLogger } from "../lib/logger.js";
import { errorMessage } from "../shared/error-message.js";
import { t } from "../i18n/index.js";
import { hostDirectoryFloorPierces } from "../plugins/sandbox-authority.js";
import { resolvePluginPaths } from "../plugins/plugin-paths.js";
import { assertSandboxWritePolicySize, buildMandatorySandboxWritePolicy, closedGitContainerRows, compactSandboxWriteDenies, defaultSystemGitConfigPaths, isCanonicalPathWithin, isGrantPathWithin } from "./sandbox-write-policy.js";
export { isGrantPathWithin } from "./sandbox-write-policy.js";
import { closeAllEgressRelayConnections, closeEgressRelayConnections, egressRelayViolationLines, startEgressRelayService, stopEgressRelayService, subscribeEgressRelayViolations } from "./egress-relay/relay.js";
import { noteSandboxUnixSocketPolicy } from "./egress-identity.js";
import {
  clearPosixRelayCapability,
  getExtensionBackendPlan,
  getExtensionHolderReadiness,
  getLinuxHolderSupport,
  getMacHolderCapability,
  getWindowsHolderBackendPlan,
  isPluginWorkerConfinementRequestedAtBoot,
  isPosixExtensionConfinementForcedAtBoot,
  isShellSandboxRequestedAtBoot,
} from "./sandbox-capability.js";
import { defaultHooksDir, isSameHooksDir } from "../hooks/hook-discovery.js";
import { deferWatchedReceipt, WatchedQuarantineError, prepareAbsentProtectedWatch, resetWatchedRows, sweepWatchedRows } from "./windows-watched-rows.js";

import type {
  SandboxRuntimeConfig,
  NetworkConfig,
  FilesystemConfig,
  FilesystemPathEntry,
  WindowsConfig,
  SandboxAskCallback,
  ParentProxyRouter,
} from "./sandbox-config-types.js";

const log = createLogger("os-sandbox");
// Platform simulation must not turn a non-native host into a native helper host.
const HOST_PLATFORM = process.platform;

// Install-time proxy permits and runtime bind ports must use this same range or all egress fails. Mirror the package constant to avoid static bundling that breaks binary resolution; a drift test pins equality.
export const DEFAULT_WINDOWS_PROXY_PORT_RANGE: readonly [number, number] = [
  60080, 60089,
];

// Not an Ave remnant: the external sandbox-runtime package still ships vendor/srt-win, so it stays write-denied.
function legacyHelperWriteDenyPath(): string {
  const resources = getConfiguredHostResources();
  const appRoot = resources === undefined ? fileURLToPath(new URL("../..", import.meta.url))
    : resources.isPackaged ? join(resources.resourcePath, "app.asar.unpacked") : dirname(resources.resourcePath);
  return join(appRoot, "node_modules", "@anthropic-ai", "sandbox-runtime", "vendor", "srt-win");
}

// Only trusted host/user settings may enable weakening flags; never source them from manifests, project config or servers. Keep allowedDomains empty with strict mode off so every connection reaches its attributed ask policy; global domains bypass asks for all processes. Weak network isolation can exfiltrate through trust services, and all-socket access removes socket scoping.
export interface TrustedSandboxSettings {
  // Domains every sandboxed process may reach without the ask callback. Boot passes none (see the note above); with `strictAllowlist: true` any other host is hard-denied before the callback is consulted.
  readonly allowedDomains?: readonly string[];
  // Domains explicitly denied (takes precedence over allow).
  readonly deniedDomains?: readonly string[];
  // Enforce the allow-list strictly (no implicit infra domains).
  readonly strictAllowlist?: boolean;
  // Paths the child may read.
  readonly allowRead?: readonly string[];
  // Paths the child is denied reading (takes precedence).
  readonly denyRead?: readonly string[];
  // Paths the child may write.
  readonly allowWrite?: readonly string[];
  // Paths the child is denied writing (takes precedence).
  readonly denyWrite?: readonly FilesystemPathEntry[];
  // macOS-only: directories whose Unix-domain sockets the child may bind / connect (emitted as `network.allowUnixSockets`, the seatbelt `(subpath <dir>)` allow). The worker-UDS control channel uses this — see the WORKER UDS header. TRUSTED-ONLY: host-allocated worker control-socket dirs, never a plugin-supplied value. Ignored on Linux (seccomp is path-blind — the `allowAllUnixSockets` weakening + the `--bind` of the writable dir apply instead) and on Windows (no UDS primitive). Maintained additively at runtime via registerWorkerUnixSocketDir.
  readonly allowUnixSocketDirs?: readonly string[];
  // Sandbox-weakening flags. TRUSTED-ONLY (see the trust-boundary note above). Never wire a plugin/project-config path to any field in this object.
  readonly weakening?: {
    readonly allowAppleEvents?: boolean;
    readonly enableWeakerNetworkIsolation?: boolean;
    readonly allowAllUnixSockets?: boolean;
  };
  // Set both parent proxy values explicitly: empty strings enforce direct connection, while undefined fields or {} inherit ambient host proxy variables. Only explicit trusted URLs may opt into chaining.
  readonly upstreamProxy?: {
    readonly http?: string;
    readonly https?: string;
    readonly noProxy?: string;
    // Trust an upstream proxy that runs on this host (cntlm, px, …) to resolve names this host cannot. Off (the default), such a name is refused, with a reason saying so: a proxy on this host resolves the name itself after Ave's check and could connect back to this host (DNS rebinding). On, the name is forwarded like to a remote upstream and treated as unverified (at most This conversation) — accepting that residual risk. A remote upstream always gets that treatment; names this host resolves are pinned either way. TRUSTED-ONLY, like the URLs.
    readonly resolvesNames?: boolean;
  };
  // The per-destination route hook (carried sandbox-runtime patch part 4, `SandboxManager.setParentProxyRouter`). TRUSTED-ONLY. When present it replaces upstreamProxy for routing: the sandbox runtime asks it once per destination decision and dials over the answered routes in order. Boot passes the router built from the main-owned `upstreamProxy` setting (`src/permissions/upstream-proxy.ts`); the static `parentProxy` stays the explicit-empty floor, so the ambient environment is never inherited by the sandbox runtime itself.
  readonly upstreamRouter?: ParentProxyRouter;
  // Windows-only sandbox settings (egress proxy). TRUSTED-ONLY — the proxy port range must agree with what the install flow WFP-permits. `proxyPortRange`: the loopback PERMIT range the egress proxy binds. Defaults to DEFAULT_WINDOWS_PROXY_PORT_RANGE when omitted (which is also what the install WFP-permits by default), so the proxy bind range always matches the WFP rule. Set explicitly only when an enterprise install used a non-default range. Has no effect off win32.
  readonly windows?: {
    readonly proxyPortRange?: readonly [number, number];
    /** Start the proxy first and prepare session isolation concurrently. */
    readonly backgroundInitialization?: boolean;
    // Start the proxy for commands confined by another substrate. Native wraps refuse and confinement gates stay off in this mode.
    readonly externalConfinement?: boolean;
  };
  // The REAL Electron `app.getPath("userData")` for this process, threaded in from a TRUSTED main-process caller (boot.ts) that CAN import `electron`. When present: this EXACT path is denied (handles `--user-data-dir`, XDG_CONFIG_HOME, and future productName changes correctly). When absent: getDefaultSensitiveReadDenyPaths falls back to a per-platform os.homedir + literal derivation so there is always SOME coverage even without the threaded value (e.g. the mcp-client wrap path). do NOT derive this from plugin manifests, project config, or any untrusted source — only from `electron.app.getPath("userData")` in the main process.
  readonly userDataDir?: string;
  // Trusted host lookup for the current user's Documents known folder.
  readonly resolveWindowsDocumentsPath?: () => string;
}

// A holder's filesystem request: scoping only, never network or weakening flags.
export interface HolderFilesystemRequest {
  readonly approvedDirectoryReads?: readonly string[];
  // Paths the child may write.
  readonly allowWrite?: readonly string[];
  // Paths the child may read (e.g. cwd re-allowed after a HOME-wide deny).
  readonly allowRead?: readonly string[];
  // Paths the child is denied reading (e.g. $HOME, to fix the read-jail leak).
  readonly denyRead?: readonly string[];
  // Paths the child is denied writing (takes precedence over allowWrite).
  readonly denyWrite?: readonly FilesystemPathEntry[];
  // Reads this wrap may hold inside the protected read floor, each one also named in `allowRead`. Without it every `allowRead` entry under the floor is withheld. Composers set it for an exact user hook script, the builtin shell's configured saved-session root, or a plugin's declared `hostDirectory` that pierces the floor (`certs`). Anything else is refused (see readGrantsOutsideReadDenies).
  readonly floorPierces?: readonly string[];
}

/** Additional read roots never reopen a private namespace or overlap writable reach. */
export function assertPluginDirectoryReadBoundary(
  path: string,
  write: readonly string[] = [],
  hostStorage: readonly string[] = [],
): void {
  assertReadFolderBoundary(path, [...hostStorage, ...write], getProtectedReadDenyFloor());
}

/** The folder of a program from the host's PATH. A user deny inside it stays a deny row; one that covers it refuses. */
export function pathRuntimeFolderBoundary(writable: readonly string[]): (path: string) => void {
  const floor = getProtectedReadDenyPaths(undefined, []);
  const covering = protectedReadDenyMatcher(floor);
  return path => assertReadFolderBoundary(path, writable, floor, covering);
}

function assertReadFolderBoundary(path: string, reserved: readonly string[], floor: readonly string[], covering = protectedReadDenyMatcher(floor)): void {
  const intersects = (root: string) => isWindowsPathAtOrUnder(path, root) || isWindowsPathAtOrUnder(root, path);
  const privateRoots = [
    aveHome(), ...aveHomeReadBoundaryRoots(), ...appOwnedSandboxPrivateRoots(),
    ...pluginOwnedReadRoots(), resolvePluginPaths().cacheRoot, mxcRuntimeRootFloorPath(), ...reserved,
  ];
  if (privateRoots.some(intersects) || covering(path) !== undefined
    || userReadDenyCovering(getUserReadDenies())(canonicalizePathForMatch(path)) !== undefined
    || floor.some(root => win32.isAbsolute(root) && !isMxcReadPattern(root) && intersects(root))) {
    throw new PluginDirectoryReadGrantError("plugin-read-root-protected");
  }
}

// `network.allowLocalBinding` opens outbound loopback to every port, which would let any sandboxed process reach any other invocation's proxy listener and be attributed to it. Ave never sets it; a config that does is a bug, refused here (the carried sandbox-runtime patch refuses the wrap as well).
function assertNoLocalBinding(config: SandboxRuntimeConfig): void {
  if (config.network.allowLocalBinding === true) {
    throw new Error("Sandbox runtime config: network.allowLocalBinding would void per-invocation egress identity; Ave never sets it");
  }
}

// Close every open connection the proxy let through to `host:port` for these invocations (a revoked grant's tunnels). Returns how many were closed; 0 before initialization (nothing can be open then).
export function closeEgressConnections(tokens: readonly string[], host: string, port: number): number {
  if (tokens.length === 0) return 0;
  return closeEgressRelayConnections(tokens, host, port);
}

// Close every connection the proxy allowed, for every invocation: when the upstream proxy setting changes, a tunnel opened through the old upstream (or direct, before one was required) must not outlive it, as a revoked grant's connections do not. Returns how many were closed.
export function closeAllEgressConnections(): number {
  return closeAllEgressRelayConnections();
}

function withTailnetPortDenies(network: NetworkConfig, ownerDenies: readonly string[]): NetworkConfig {
  const { deniedDomainReasons, ...rest } = network;
  const reasons = { ...deniedDomainReasons };
  const denies = new Set(network.deniedDomains.filter(entry => reasons[entry] !== TAILNET_LOOPBACK_DESTINATION));
  for (const [entry, reason] of Object.entries(reasons)) if (reason === TAILNET_LOOPBACK_DESTINATION) delete reasons[entry];
  for (const entry of ownerDenies) denies.add(entry);
  // A port rule runs before the proxy allowlists and before parent routing can choose a resolver.
  for (const port of tailnetListenerPorts()) {
    const entry = `*:${port}`;
    denies.add(entry);
    reasons[entry] = TAILNET_LOOPBACK_DESTINATION;
  }
  return { ...rest, deniedDomains: [...denies], ...(Object.keys(reasons).length > 0 ? { deniedDomainReasons: reasons } : {}) };
}

const violationSubscriptions = new Set<() => void>();

function sweepWatchedRowsForNextResult(context: { readonly commandId: string; readonly command?: string }): Promise<void> {
  return sweepWatchedRows(context).then(
    receipt => { if (receipt !== undefined) deferWatchedReceipt(receipt); },
    (error: unknown) => {
      log.error(errorMessage(error));
      if (error instanceof WatchedQuarantineError) deferWatchedReceipt(error.message);
    });
}

// Trusted policy settings for the current confinement session.
let _baseTrustedSettings: TrustedSandboxSettings | undefined;
// The shared loopback range that confined extension processes can reach.
export function getWindowsProxyPortRange(): readonly [number, number] {
  return _baseTrustedSettings?.windows?.proxyPortRange ?? DEFAULT_WINDOWS_PROXY_PORT_RANGE;
}

type WindowsDocumentsQuery = (signal?: AbortSignal) => Promise<string>;

interface OsSandboxSession {
  readonly queryWindowsDocumentsPath?: WindowsDocumentsQuery;

}

function createSandboxSession(
  queryWindowsDocumentsPath?: WindowsDocumentsQuery,
): OsSandboxSession {
  return { queryWindowsDocumentsPath };
}

let sandboxSession: OsSandboxSession | undefined;
const windowsDocumentsPathScope = new AsyncLocalStorage<{
  readonly session: OsSandboxSession;
  readonly resolvePath: () => string;
}>();

export function scopedWindowsDocumentsPath(): (() => string) | undefined {
  const scope = windowsDocumentsPathScope.getStore();
  return scope?.session === sandboxSession ? scope?.resolvePath : undefined;
}

async function resolveWindowsDocumentsPath(query: WindowsDocumentsQuery, signal?: AbortSignal): Promise<() => string> {
  signal?.throwIfAborted();
  let path: string;
  try { path = await query(signal); }
  catch { path = ""; }
  signal?.throwIfAborted();
  return () => path;
}

/** Nested policy composers share the same Documents answer for this operation. */
export async function runWithSandboxWritePreflight<T>(signal: AbortSignal | undefined, compose: () => T | Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const session = sandboxSession;
  if (process.platform !== "win32" || session?.queryWindowsDocumentsPath === undefined || scopedWindowsDocumentsPath() !== undefined) return compose();
  const resolvePath = await resolveWindowsDocumentsPath(session.queryWindowsDocumentsPath, signal);
  assertWindowsSession(session);
  return windowsDocumentsPathScope.run({ session, resolvePath }, compose);
}

function assertWindowsSession(session: OsSandboxSession): void {
  if (sandboxSession !== session || !active) throw new Error("Windows sandbox session was reset");
}

function spelledPathEntries(entries: readonly FilesystemPathEntry[], field: string): string[] {
  return entries.map(entry => {
    if (typeof entry === "string") return entry;
    if (field === "denyWrite" && entry.literal === true) return entry.path;
    throw new Error(`Filesystem policy requires plain spellings for ${field}`);
  });
}

function filesystemDenyEntryKey(entry: FilesystemPathEntry): string {
  return typeof entry === "string" ? `pattern:${entry}` : `literal:${entry.path}`;
}

// Canonicalize macOS private-root denies and spell the last character as a glob class so late deny emission preserves own-directory re-allows under broader grants. Literal denies would override them; other private directories stay denied. Linux keeps literal masks because grants bind back inside them.
function sandboxReadDenyPaths(denyRead: readonly string[], exactRoots: readonly string[]): string[] {
  if (process.platform !== "darwin") return [...denyRead];
  const roots = new Set(exactRoots.flatMap((path) => [path, normalizePathForSandbox(path)]));
  return denyRead.map((path) => (roots.has(path) ? exactSeatbeltDenyGlob(path) : path));
}

function exactSeatbeltDenyGlob(root: string): string {
  let real = root;
  try {
    real = realpathSync(root);
  } catch (error) {
    // Not created yet: nothing is under it to read, and the deny still names it.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (/[*?[\]]/.test(real)) {
    throw new Error(`sandbox: ${real} contains glob characters; the read deny cannot name it exactly`);
  }
  return `${real.slice(0, -1)}[${real.slice(-1)}]`;
}

// Plugin storage: the plugins root, agent plugin data, and installed agent plugin packages.
function pluginOwnedReadRoots(): string[] {
  const home = aveHome();
  return [resolvePluginPaths().pluginsRoot, agentPluginDataRoot(), join(home, "packages", "agent-plugin")];
}

// Grant only the outermost approved envelope: nested junctions can be swapped before ACL stamping, which follows targets. Host-created roots rely on protected parents; chosen roots rely on user consent and unwritable parents. Shared-account grants provide no inter-plugin isolation, and overlapping chosen roots remain a limitation.
export function outermostContainingRoots(paths: readonly string[], roots: readonly string[]): string[] {
  return withLocalityDecision(() => {
    const out: string[] = [];
    for (const path of paths) {
      const containing = roots.filter((root) => isGrantPathWithin(root, path));
      const outermost = containing.find((root) => !containing.some((other) =>
        other !== root && isGrantPathWithin(other, root) && !isGrantPathWithin(root, other)));
      if (outermost === undefined) {
        throw new Error(`[os-sandbox] ${path} lies under none of ${roots.join(", ")}`);
      }
      if (!out.includes(outermost)) out.push(outermost);
    }
    return out;
  });
}

// The paths of a Windows plugin grant that would reach past the plugin's own directories into plugin storage (pluginOwnedReadRoots). Windows has no deny there, so the grant itself is held to it: a path may lie inside the plugins root only under the plugin's own install (`<plugins>/<id>`) or generation cache (`<plugins>/.cache/<id>`); never inside an agent plugin's roots, which no `entry` plugin owns; and never at or above any of the roots, since an inheriting grant there would cover every plugin under it. Empty when the grant is the plugin's own.
export function pluginGrantPathsBeyondOwnRoots(pluginId: string, paths: readonly string[]): string[] {
  const fold = (path: string): string => (process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path));
  const within = (path: string, root: string): boolean => {
    const rel = relative(fold(root), fold(path));
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  const { pluginsRoot, cacheRoot } = resolvePluginPaths();
  // The roots are compared in the same drive spelling as the grants; a root with none refuses every grant.
  const roots = pluginOwnedReadRoots().map(windowsDriveSpelling);
  const own = [join(pluginsRoot, pluginId), join(cacheRoot, pluginId)].map(windowsDriveSpelling);
  if (!isDefinedList(roots) || !isDefinedList(own)) return [...paths];
  // Win32 trims a trailing dot or space and opens an 8.3 alias as its long name, so such a component where a root's path
  // continues may name that root's own component; it is refused rather than compared as written. So is a component past the
  // drive with a `:`, which NTFS reads as a stream of that component (`plugins::$INDEX_ALLOCATION` opens `plugins`).
  const respelled = (segment: string, index: number): boolean => segment !== "." && segment !== ".."
    && (/[. ]$/u.test(segment) || /~\d+(?:\.|$)/u.test(segment) || (index > 0 && segment.includes(":")));
  const respellsRoot = (path: string): boolean => {
    if (process.platform !== "win32") return false;
    const segments = fold(path).split(sep);
    return roots.some((root) => {
      const rootSegments = fold(root).split(sep);
      return segments.some((segment, index) => index <= rootSegments.length && respelled(segment, index) && segment !== rootSegments[index]
        && segments.slice(0, index).every((prefix, at) => prefix === rootSegments[at]));
    });
  };
  return paths.filter((spelled) => {
    const path = windowsDriveSpelling(spelled);
    return path === undefined
      || respellsRoot(path)
      || roots.some((root) => within(root, path))
      || (roots.some((root) => within(path, root)) && !own.some((ownRoot) => within(path, ownRoot)));
  });
}

function isDefinedList(values: readonly (string | undefined)[]): values is string[] {
  return values.every(value => value !== undefined);
}

// The plain drive spelling of a `\\?\`, `\\.\` or loopback-share alias, so a lexical check compares it with drive paths; the path
// itself for any other unaliased spelling; undefined, for the check to refuse, when no drive path provably names it.
function windowsDriveSpelling(path: string): string | undefined {
  const spelling = classifyWindowsSpelling(path);
  if (spelling.kind === "ambiguous") return undefined;
  if (spelling.kind === "unanchored") return path;
  if (spelling.driveAlias !== undefined) return spelling.driveAlias;
  return spelling.kind === "device-opaque" || (spelling.kind === "share" && spelling.extended) ? undefined : path;
}

const admittedWindowsPolicies = new WeakMap<object, {
  readonly pinned: Partial<FilesystemConfig>;
  readonly requested: WindowsGrantRequests;
}>();

interface WindowsDenyLists {
  readonly denyRead?: readonly FilesystemPathEntry[] | undefined;
  readonly denyWrite?: readonly FilesystemPathEntry[] | undefined;
}

function windowsAclBudgetError(error: unknown, configured: boolean): unknown {
  return process.platform === "win32" && error instanceof WindowsSandboxError
    && error.code === "acl_policy_too_large"
    ? new Error(t(configured ? "sandboxPolicy.configuredDeniesTooLarge" : "sandboxPolicy.tooLarge"), { cause: error })
    : error;
}

function hasConfiguredDenies(filesystem: WindowsDenyLists | undefined): boolean {
  return Boolean(filesystem?.denyRead?.length || filesystem?.denyWrite?.length);
}

function assertWindowsPolicyBudget(filesystem: WindowsDenyLists, configured = false): void {
  if (process.platform !== "win32") return;
  try {
    assertWindowsAclPolicyBudget(filesystem.denyRead, filesystem.denyWrite);
  } catch (error) {
    throw windowsAclBudgetError(error, configured);
  }
}

// Grant admission pins first, checks the pinned result, and hands off those same entries.
// Denies retain their own conservative projection; uncertainty must keep a deny, never admit a grant.
function admitFilesystemPolicy<T extends Pick<TrustedSandboxSettings, "allowRead" | "allowWrite" | "denyRead" | "denyWrite">>(filesystem: T, consumer: "runtime" | "mxc" = "runtime"): T {
  if (process.platform === "win32") {
    const requested = expandWindowsGrantRequests({
      allowRead: [...(filesystem.allowRead ?? [])], allowWrite: [...(filesystem.allowWrite ?? [])],
    });
    const pinned = pinWindowsGrantRequests(requested);
    const checked = checkedWindowsGrantPaths([...(pinned.allowRead ?? []), ...(pinned.allowWrite ?? [])]);
    // Preserve requested breadth as well as the resolved target after pinning.
    try {
      assertWindowsMachineRootWriteGrants(requested.allowWrite);
    } catch (cause) {
      throw new Error(`Windows filesystem grant reparse target refused: ${errorMessage(cause)}`, { cause });
    }
    const paths: Partial<Record<"allowRead" | "allowWrite", string[]>> = {};
    const split = pinned.allowRead?.length ?? 0;
    for (const field of ["allowRead", "allowWrite"] as const) {
      if (filesystem[field] === undefined) continue;
      paths[field] = consumer === "runtime" ? windowsPinnedPaths(pinned[field] ?? [])
        : field === "allowRead" ? checked.slice(0, split) : checked.slice(split);
    }
    const admitted = { ...filesystem, ...paths };
    try {
      assertWindowsMachineRootWriteGrants(admitted.allowWrite ?? []);
    } catch (cause) {
      throw new Error(`Windows filesystem grant reparse target refused: ${errorMessage(cause)}`, { cause });
    }
    admittedWindowsPolicies.set(admitted, { pinned, requested });
    return admitted;
  }
  const normalize = (path: string): string => {
    const normalized = normalizePathForSandbox(path);
    const expansionHome = leadingTildeHome(path);
    // The runtime's pattern parser has no escape syntax. An expanded literal must never become a pattern.
    if (process.platform !== "win32" && (
      (expansionHome !== undefined && containsGlobChars(expansionHome)) ||
      (!isAbsolute(path) && expansionHome === undefined && containsGlobChars(process.cwd())) ||
      (!containsGlobChars(path) && containsGlobChars(normalized))
    )) {
      throw new Error(`filesystem-expansion-glob: expanded path cannot be represented literally: ${JSON.stringify(path)}`);
    }
    return normalized;
  };
  const admitted = {
    ...filesystem,
    ...(filesystem.allowRead !== undefined ? { allowRead: filesystem.allowRead.map(normalize) } : {}),
    ...(filesystem.allowWrite !== undefined ? { allowWrite: filesystem.allowWrite.map(normalize) } : {}),
    ...(filesystem.denyRead !== undefined ? { denyRead: filesystem.denyRead.map(normalize) } : {}),
    ...(filesystem.denyWrite !== undefined ? { denyWrite: filesystem.denyWrite.map(entry => typeof entry === "string"
      ? normalize(entry) : { ...entry, path: normalizePathForSandbox(entry.path, { literal: true }) }) } : {}),
  };
  return admitted;
}

function finishFilesystemPolicy(
  filesystem: Partial<FilesystemConfig>, admitted: object, configuredDenies: readonly FilesystemPathEntry[], hasOverrides: boolean,
  purpose: "sandbox-config" | "per-exec" = "sandbox-config",
): Partial<FilesystemConfig> {
  const denyWrite = compactSandboxWriteDenies(filesystem.denyWrite ?? []);
  if (Object.isFrozen(filesystem.denyWrite)) Object.freeze(denyWrite);
  filesystem = { ...filesystem, denyWrite };
  assertSandboxWritePolicySize(filesystem.denyWrite ?? [], undefined, compactSandboxWriteDenies(configuredDenies));
  if (process.platform !== "win32") return filesystem;
  assertWindowsPolicyBudget(filesystem, hasOverrides);
  const pinned = admittedWindowsPolicies.get(admitted)?.pinned;
  if (pinned === undefined) throw new Error("Filesystem policy was not admitted");
  const retain = (entries: readonly FilesystemPathEntry[], source: readonly FilesystemPathEntry[]) => {
    const grants = new Map(source.map(entry => [typeof entry === "string" ? entry : entry.path, entry] as const));
    return entries.map(entry => {
      const path = typeof entry === "string" ? entry : entry.path;
      const original = grants.get(path);
      if (original === undefined) throw new Error("Filesystem grant differs from pinned admission");
      if (typeof original !== "string") void original.path;
      return original;
    });
  };
  const pinnedRead = retain(filesystem.allowRead ?? [], pinned.allowRead ?? []);
  const pinnedWrite = retain(filesystem.allowWrite ?? [], pinned.allowWrite ?? []);
  if (!windowsObligationsApply()) {
    return { ...filesystem, allowRead: existingWindowsGrants(pinnedRead), allowWrite: existingWindowsGrants(pinnedWrite) };
  }
  const read = windowsRuntimeGrants(pinnedRead);
  const write = windowsRuntimeGrants(pinnedWrite);
  const rows = [
    ...read.map(entry => ({ entry, path: entry.path, access: "read" as const })),
    ...write.map(entry => ({ entry, path: entry.path, access: "write" as const })),
  ];
  const set = admitObligations({
    purpose, principal: "os-sandbox",
    rows: rows.map(({ path, access }) => ({
      spelling: { path, literal: true }, polarity: { effect: "allow", access },
      source: purpose === "per-exec" ? "per-command" : "settings",
    })),
  });
  const issued = new Map(consumeObligations(set, purpose).map(row => [`${row.polarity.access}\0${row.origin.row}`, row]));
  const runtime = (access: "read" | "write") => rows.filter(entry => entry.access === access).map(({ entry, path }) => {
    const row = issued.get(`${access}\0${path}`);
    if (row?.identity == null || row.kind === "missing" || row.target !== path
      || row.identity.volumeSerial !== entry.admitted.volumeSerial || row.identity.fileId !== entry.admitted.fileId) {
      throw new Error("Windows runtime grant identity changed during admission");
    }
    const { admitted: identity } = admittedWindowsEntry(row.target, { kind: row.kind, ...row.identity });
    return Object.freeze({ get path() { return entry.path; }, literal: true, admitted: identity }) satisfies FilesystemPathEntry;
  });
  if (![...(filesystem.denyRead ?? []), ...denyWrite].every(isAdmittedWindowsEntry)) {
    throw new Error("Windows runtime policy contains an unadmitted deny");
  }
  return { ...filesystem, allowRead: runtime("read"), allowWrite: runtime("write") };
}

/** Admit only this holder's roots. This path never consults live account grants or changes host ACLs. */
export function admitMxcExtensionFilesystem(
  ...args: Parameters<typeof admitMxcExtensionFilesystemInSnapshot>
): ReturnType<typeof admitMxcExtensionFilesystemInSnapshot> {
  return withLocalityDecision(() => inAveHomeBoundarySnapshot(undefined, () => admitMxcExtensionFilesystemInSnapshot(...args)));
}

function admitMxcExtensionFilesystemInSnapshot(filesystem: HolderFilesystemRequest, ownership?: MxcExtensionFilesystemOwnership,
  stagingRoot?: string, dependency?: WindowsDependencyWorker, packageProcess = false): {
  /** The holder's admitted policy as rows, every path literal. */
  readonly model: PolicyModel;
  readonly configuredWriteDenies: readonly string[];
  readonly assertStillValid: () => void;
} {
  if (process.platform !== "win32") throw new Error("Container filesystem admission requires win32");
  if (filesystem.allowRead === undefined || filesystem.allowWrite === undefined) {
    throw new Error("Container filesystem admission requires explicit holder read and write roots");
  }
  const lexicalNamespaces = [...pluginOwnedReadRoots(), resolvePluginPaths().cacheRoot, ...appOwnedSandboxPrivateRoots()];
  const namespacePins = pinWindowsFilesystemConfig<Partial<FilesystemConfig>>({ allowRead: lexicalNamespaces, allowWrite: [] });
  const namespaceRoots = [...lexicalNamespaces, ...checkedWindowsGrantPaths(namespacePins.allowRead ?? [])];
  assertMxcExtensionFilesystemOwnership({ ...filesystem, allowRead: filesystem.allowRead, allowWrite: filesystem.allowWrite,
    pluginNamespaceRoots: namespaceRoots, ownership });
  const ownershipPins = ownership === undefined ? undefined : pinWindowsFilesystemConfig<Partial<FilesystemConfig>>({
    allowRead: [...ownership.readRoots, ...ownership.hostStorageRoots], allowWrite: [...ownership.writeRoots],
  });
  const ownershipReads = ownershipPins?.allowRead ?? [];
  const ownershipPaths = checkedWindowsGrantPaths([...ownershipReads, ...(ownershipPins?.allowWrite ?? [])]);
  const pinnedOwnership = ownership === undefined ? undefined : {
    readRoots: ownershipPaths.slice(0, ownership.readRoots.length),
    hostStorageRoots: ownershipPaths.slice(ownership.readRoots.length, ownershipReads.length),
    writeRoots: ownershipPaths.slice(ownershipReads.length),
  };
  const assertApprovedDirectoryReadBoundaries = () => {
    for (const path of filesystem.approvedDirectoryReads ?? []) {
      if (!filesystem.allowRead?.includes(path)) throw new PluginDirectoryReadGrantError("plugin-read-root-unverified");
      assertPluginDirectoryReadBoundary(path, [...(filesystem.allowWrite ?? []), ...(pinnedOwnership?.writeRoots ?? [])],
        [...namespaceRoots, ...(ownership?.hostStorageRoots ?? []), ...(pinnedOwnership?.hostStorageRoots ?? [])]);
    }
  };
  assertApprovedDirectoryReadBoundaries();
  const admitted = admitFilesystemPolicy({
    allowRead: [...filesystem.allowRead], allowWrite: [...filesystem.allowWrite],
    denyRead: [...(filesystem.denyRead ?? [])],
    denyWrite: [...(filesystem.denyWrite ?? []), ...(_baseTrustedSettings?.denyWrite ?? [])],
  }, "mxc");
  const pinned = admittedWindowsPolicies.get(admitted)?.pinned;
  if (pinned === undefined) throw new Error("Container filesystem admission has no pinned identity");
  if ([pinned.allowRead, pinned.allowWrite].some(entries => entries !== undefined && existingWindowsGrants(entries).length !== entries.length)) {
    throw new Error("Container filesystem grant target is missing");
  }
  if ([...admitted.allowRead, ...admitted.allowWrite].some(path => win32.parse(path).root === win32.normalize(path))) {
    throw new Error("Container filesystem volume roots permit query access only");
  }
  assertMxcExtensionFilesystemOwnership({ allowRead: admitted.allowRead, allowWrite: admitted.allowWrite,
    pluginNamespaceRoots: namespaceRoots, ownership: pinnedOwnership });
  const floor = getDefaultSensitiveDenyPaths(_baseTrustedSettings?.userDataDir);
  const pierces = filesystem.floorPierces ?? [];
  const sensitiveWriteDenies = getDefaultSensitiveWriteDenyEntries();
  const mandatory = buildMandatorySandboxWritePolicy(
    admitted.allowWrite.map(path => ({ path, literal: true as const })), _baseTrustedSettings?.userDataDir,
    spelledPathEntries(sensitiveWriteDenies, "denyWrite"),
  );
  // Product rows name literal paths. User read patterns are expanded by the container rank.
  const literalDenies = (entries: readonly FilesystemPathEntry[], write = false): readonly string[] => [...new Set(entries.flatMap(entry => {
    const raw = typeof entry === "string" ? entry : entry.path;
    if (/^\/(?!\/)/.test(raw)) return [];
    const expanded = write && typeof entry !== "string" ? raw : expandLeadingTilde(expandWindowsEnvRefs(raw));
    if (/[*?]/u.test(stripExtendedPathPrefix(expanded)) || !win32.isAbsolute(expanded) || isUncPath(expanded)) {
      throw new Error("Container filesystem deny cannot be represented literally");
    }
    const literal = win32.normalize(expanded);
    // A literal that no local route proves refuses the container policy.
    try { return [literal, stripExtendedPathPrefix(withLocalityDecision(() => localFs.realpathNative(admitLocalRoute(literal).verdict)))]; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return [literal];
      throw error;
    }
  }))];
  // Only the shared private/namespace masks are re-openable by this holder's own leaf roots.
  // An explicit literal deny below those masks, or anywhere else, remains a hard floor.
  const reallowableMasks = literalDenies([...appOwnedSandboxPrivateRoots(), ...namespaceRoots, ...aveHomeReadBoundaryMasks()]);
  const samePath = (left: string, right: string): boolean => foldPath(left) === foldPath(right);
  const explicitReadFloor = literalDenies(admitted.denyRead).filter(path => !reallowableMasks.some(mask => samePath(path, mask)));
  const protectedFloor = [...new Set([...literalDenies(floor), ...explicitReadFloor])];
  // The user's denies are stated as their own rows below; the container rank refuses a pierce they cover and withholds what they deny.
  const allowRead = readGrantsOutsideReadDenies(admitted.allowRead, protectedFloor, pierces, [], dependency,
    packageProcess ? pinnedOwnership?.readRoots : undefined);
  const readDenies = literalDenies([
    ...getDefaultSensitiveReadDenyPaths(), ...admitted.denyRead,
    ...aveHomeReadBoundaryRoots(), ...namespaceRoots, ...(pinnedOwnership?.hostStorageRoots ?? []),
  ]);
  const requiredWrites = new Set(mandatory.windowsRequiredWriteDenies);
  const ownWorktreeConfigs = new Set(mandatory.windowsOwnWorktreeConfigs.map(foldPath));
  // Only the mandatory floor's own copy of a required row gives way to it; sensitive and configured denies keep their outcome.
  const writeFloor = literalDenies([...sensitiveWriteDenies, ...admitted.denyWrite,
    ...mandatory.denyWrite.filter(entry => !requiredWrites.has(typeof entry === "string" ? entry : entry.path))], true);
  const model = buildPolicyModel({
    floors: [
      ...readDenies.map((path) => policyFloorRow(path, "denied", "read-boundary", true)),
      ...writeFloor.map((path): PolicyFloorRow => ({ ...policyFloorRow(path, "ro", "protected-name", true),
        ...(ownWorktreeConfigs.has(foldPath(path)) ? { ownWorktreeConfig: true as const } : {}) })),
      ...[...requiredWrites].map((path) => requiredWriteDenyRow(path)),
      ...protectedFloor.map((path) => policyFloorRow(path, "denied", "secrets", true)),
      // The user's denies stay spellings: a pattern is expanded when the launch is ranked.
      ...getUserReadDenies().map((path) => policyFloorRow(path, "denied", "user-deny", false)),
    ],
    userGrants: [],
    extensionManifests: [
      ...mandatory.allowWrite.map((path) => policyGrantRow(path, "rw", "extension-manifest", true)),
      ...allowRead.map((path) => policyGrantRow(path, "ro", "extension-manifest", true)),
      ...pierces.map((path) => policyGrantRow(path, "ro", "floor-pierce", true)),
    ],
    launchGrants: closedGitContainerRows(mandatory.closedGitContainers),
  });
  assertSandboxWritePolicySize([...writeFloor, ...requiredWrites], undefined, admitted.denyWrite);
  const grantEntries = [...(pinned.allowRead ?? []), ...(pinned.allowWrite ?? []),
    ...ownershipReads, ...(ownershipPins?.allowWrite ?? []), ...(namespacePins.allowRead ?? [])];
  const assertStillValid = (): void => withLocalityDecision(() => {
    assertApprovedDirectoryReadBoundaries();
    checkedWindowsGrantPaths(grantEntries);
    assertMxcExtensionFilesystemOwnership({ allowRead: admitted.allowRead, allowWrite: admitted.allowWrite,
      pluginNamespaceRoots: namespaceRoots, ownership: pinnedOwnership });
    // The callers checked their spellings; these are the identities the container is granted.
    assertWriteGrantsOutsideConfinementState(admitted.allowWrite, declaredConfinementStatePaths(), stagingRoot);
  });
  assertStillValid();
  return {
    model, assertStillValid,
    get configuredWriteDenies() { return literalDenies(_baseTrustedSettings?.denyWrite ?? [], true); },
  };
}

let active = false;
let sandboxInitializationPending = false;
let sandboxResetPending: Promise<void> | undefined;

// Whether the sandbox runtime is initialized in this process. The sandbox runtime activates when the shell sandbox OR plugin-worker confinement was requested, so this alone does not say a given substrate is confined: a shell spawn path asks isShellSandboxActive. The raw state is for the runtime's own plumbing (wrap self-gates, the shared network config refresh) and for paths that serve both kinds.
export function isOsSandboxActive(): boolean {
  return active;
}

/** The offline holder requires this boot's proof and the shared Ave home privacy floor. */
export function isOfflineHolderConfinementActive(): boolean {
  if (!active || getAveHomePrivacyFailure() !== undefined) return false;
  if (process.platform === "linux") return provenLinuxHolderRoute()?.offlineProven === true;
  return process.platform === "darwin" && getMacHolderCapability()?.state === "ready";
}

/** Published Windows confinement requires the relay to remain active. */
export function isWindowsBackgroundConfinementRuntimeActive(): boolean {
  return active;
}

/** Identities that every piece of Windows confinement evidence is bound to: the session, its liveness and its deny protection. */
export function getWindowsConfinementRoute(): readonly unknown[] {
  return [sandboxSession, active];
}

// Host-shell spawn gate (bash / powershell tools, the workspace terminal): the sandbox runtime is active AND the shell sandbox (`features.osToolSandbox`) was requested at boot.
export function isShellSandboxActive(): boolean {
  return process.platform === "win32" && active && isShellSandboxRequestedAtBoot();
}

/**
 * What the gate answers a waiting start now, with no consent: a backend that became ready after boot confines it.
 * The gate still refuses an ordinary spawn then; the retry takes the container entry, and the gate decides again there.
 */
export function probeExtensionStart(holder?: "worker"): ExtensionStartRecheck {
  try {
    assertExtensionStartAllowed(holder === undefined ? undefined : { holder });
    return "confined";
  } catch (error) {
    if (error instanceof MxcNativeEntryRequiredError) return "confined";
    return isExtensionStartConsentRequired(error) ? error.unconfinedCause : "refused";
  }
}

export function assertForcedPosixExtensionStartAllowed(): void {
  if (isPosixExtensionConfinementForcedAtBoot() && getExtensionHolderReadiness() !== "ready") {
    throw new MxcProcessContractError("Extension start refused: AVE_PLUGIN_WORKER_CONFINEMENT=1 requires an available extension container");
  }
}

// Refuse an extension start that nothing would confine unless a person consented to this one start.
// `backend: "mxc"` is the native entry. A legacy adapter may declare `holder: "worker"` so a selected container backend refuses it with the worker transport code (D1); every other legacy holder gets the holder-neutral native-entry refusal.
// `start` carries the per-start consent. `hostOwned` is a host process (the inference child): outside this floor, so it has no consent route and keeps its own gate.
export function assertExtensionStartAllowed(options?: { readonly backend: "mxc"; readonly mcpServer?: true; readonly userHook?: true; readonly hostOwned?: true } | {
  readonly holder?: "worker";
  readonly start?: ExtensionStartPresentation;
  readonly commit?: true;
  readonly hostOwned?: true;
}): void {
  // The platforms whose extensions run in containers: Windows, and macOS and Linux once their holder route is on.
  const containerPlatform = process.platform === "win32"
    || ((process.platform === "darwin" || process.platform === "linux") && isContainerHolderRouteEnabled(process.platform));
  const plan = containerPlatform ? getExtensionBackendPlan() : undefined;
  const nativeEntry = options !== undefined && "backend" in options;
  const legacy = nativeEntry ? undefined : options;
  if (legacy?.hostOwned !== true && (!nativeEntry || options.userHook !== true)) {
    assertForcedPosixExtensionStartAllowed();
  }
  if (nativeEntry && process.platform === "win32" && (options.userHook || options.hostOwned || options.mcpServer)) {
    if (!active || getWindowsHolderBackendPlan() === undefined) {
      throw new MxcProcessContractError("Native extension backend is not ready for this start");
    }
    assertAveHomePrivacyForConfinement();
    return;
  }
  // A macOS user hook follows the shell setting: its native entry needs this run's holder route, not the extension plan.
  if (nativeEntry && (options.userHook || options.mcpServer) && process.platform === "darwin") {
    if (!containerPlatform || getMacHolderCapability()?.state !== "ready") {
      throw new MxcProcessContractError("Native extension backend is not ready for this start");
    }
    return;
  }
  // Linux has no extension plan: a native entry needs the holder route this app run proved.
  if (nativeEntry && process.platform === "linux") {
    if (provenLinuxHolderRoute() === undefined) throw new MxcProcessContractError("Native extension backend is not ready for this start");
    return;
  }
  // Linux once its holder route is on and extension isolation was requested (design 6.3): while the holder canary runs,
  // a start waits as a checking plan makes it wait; once the route is proven every start takes the holder. A host-owned
  // process is outside this floor and keeps its own gate, and a user who turned isolation off is not routed or asked.
  const linuxHolderPlatform = process.platform === "linux" && containerPlatform && isPluginWorkerConfinementRequestedAtBoot()
    && legacy?.hostOwned !== true;
  if (linuxHolderPlatform && getLinuxHolderSupport()?.state === "checking") throw new MxcExtensionReadinessRefusedError();
  if (linuxHolderPlatform && provenLinuxHolderRoute() !== undefined) {
    throw legacy?.holder === "worker" ? new WorkerTransportUnsupportedError() : new MxcNativeEntryRequiredError();
  }
  if (plan?.readiness === "checking" || plan?.readiness === "rejected") {
    throw new MxcExtensionReadinessRefusedError();
  }
  if (plan?.selectedBackend === "mxc" && !nativeEntry) {
    throw legacy?.holder === "worker" ? new WorkerTransportUnsupportedError() : new MxcNativeEntryRequiredError();
  }
  if (nativeEntry && (plan?.selectedBackend !== "mxc" || plan.readiness !== "ready")) {
    throw new MxcProcessContractError("Native extension backend is not ready for this start");
  }
  const waivable = !nativeEntry && legacy?.hostOwned !== true;
  const failure = getAveHomePrivacyFailure();
  if (process.platform === "win32" && failure !== undefined && !isAveHomePrivacyApprovable(failure.category)) {
    assertAveHomePrivacyForConfinement();
  }
  if (!containerPlatform || (!nativeEntry && !isPluginWorkerConfinementRequestedAtBoot())) {
    if (legacy?.commit || legacy?.start?.spend) commitWindowsExtensionStart(() => {}, "ordinary-host");
    return;
  }
  // An unpublished home, a helper that gave no answer, and every start with no consent route are refused here.
  if (failure === undefined || !isAveHomePrivacyApprovable(failure.category) || !waivable) assertAveHomePrivacyForConfinement();
  if (!waivable) return;
  // An expired readiness deadline is this same no-backend ask; it keeps its reason for the card and the notice.
  // A Linux start with its holder route unproven asks: the existing sandbox never stands in for the holder.
  const cause = failure !== undefined ? "home-privacy-unverified"
    : plan?.reason === "readiness-deadline" ? "readiness-deadline" : "no-backend";
  // No setting, rule or earlier answer stands in for it: one consent, one start.
  const start = legacy?.start;
  if (!presentExtensionStartConsent(start)) {
    throw new ExtensionStartConsentRequiredError(cause, start === undefined ? undefined : { key: start.key, identity: start.identity });
  }
}

// Reads are deny-only: allowRead only re-allows within a covering deny, so unknown paths remain readable. Project the canonical sensitive table plus trusted runtime userData and private temp/HOME roots; re-allow only each process's own private directory.
// Do not deny whole home/config/cwd/system/temp roots; use literal host-derived paths, never untrusted userData. Missing paths do not imply allow; Linux skips absent binds. Windows retains its ACL floor; private roots stay outside the write floor so each process can write its own directory.
// The Ave home is one directory deny (aveHomeReadBoundaryRoots), so its file rows are left out here; they stay on the protected floor and the write floor.
// A profile-child home's top-level children are enumerated once per composition snapshot (AveHomeBoundarySnapshot), never across commands or spawns.
export function getDefaultSensitiveReadDenyPaths(userDataDir = _baseTrustedSettings?.userDataDir): readonly string[] {
  return Object.freeze(sensitiveReadFloorRows(userDataDir).map((row) => row.path));
}

// The same list as policy rows: each path keeps the floor it came from.
function sensitiveReadFloorRows(userDataDir = _baseTrustedSettings?.userDataDir): PolicyFloorRow[] {
  const children = aveHomeProfileChildren();
  const seen = new Set<string>();
  return [
    ...getDefaultSensitiveDenyPaths(userDataDir, undefined, true, children).map((path) => policyFloorRow(path, "denied", "secrets", false)),
    ...aveHomeReadBoundaryDenies(children).map((path) => policyFloorRow(path, "denied", "ave-home", false)),
    ...appOwnedSandboxPrivateRoots().map((path) => policyFloorRow(path, "denied", "read-boundary", false)),
  ].filter(({ path }) => {
    const key = caseFoldForMatch(path.replace(/[\\/]+$/, ""));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Every spelling of the Ave home the sensitive table anchors to. Read-denied as a whole directory, so a child added later, a file created after a stamp, or a rename-over beneath it stays denied; a wrap re-opens only children AVE_HOME_READ_REALLOWS names.
export function aveHomeReadBoundaryRoots(): string[] {
  const seen = new Set<string>();
  return [aveHome(), ...sensitiveDenyHomes().map((home) => join(home, ".ave"))].filter((root) => {
    const key = caseFoldForMatch(resolve(root));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// The roots denied as one directory. On Windows a root directly beneath the OS profile is not: a stamp also denies FILE_DELETE_CHILD
// inheritably on the target's parent, and on the profile root that propagates through the whole profile and exceeds the init timeout
// (why windowsDenyTargets filters profile-child read denies). Such a home denies its top-level children instead, so the parent stamp
// lands on the home. The grant ceiling still covers every root.
function aveHomeReadBoundaryDirectoryRoots(): string[] {
  return aveHomeReadBoundaryRoots().filter((root) => !isWindowsProfileChild(root));
}

function isWindowsProfileChild(root: string): boolean {
  const profile = process.platform === "win32" ? windowsProfileHome() : undefined;
  return profile !== undefined && caseFoldForMatch(dirname(resolve(root))) === caseFoldForMatch(resolve(profile));
}

// Per profile-child home (keyed by its folded path), the top-level directories that are not wholly re-allowed, admitted through one
// native pin by the shared reparse rule. Any link, reparse point or unpinnable entry refuses; see the decision tree's Windows limit note.
function aveHomeProfileChildren(): ReadonlyMap<string, readonly string[]> {
  return withLocalityDecision(() => {
    const roots = aveHomeReadBoundaryRoots().filter(isWindowsProfileChild);
    const snapshot = currentAveHomeBoundarySnapshot();
    if (snapshot === undefined) return projectAveHomeProfileChildren(roots);
    const key = roots.map((root) => caseFoldForMatch(resolve(root))).join("|");
    type HomeProjection = { children: ReadonlyMap<string, readonly string[]> } | { error: unknown };
    const observations = matcherMemo<HomeProjection>(snapshot);
    let result = observations.get(key);
    if (result === undefined) {
      try { result = { children: projectAveHomeProfileChildren(roots) }; }
      catch (error) { result = { error }; }
      observations.set(key, result);
    }
    if ("error" in result) throw result.error;
    return result.children;
  });
}

function profileListing(root: string) {
  let names: string[] | undefined;
  try {
    // A configured home is listed only once its route is proven local.
    names = localFs.readdir(admitLocalRoute(root).verdict);
  } catch (error) {
    assertLocalityDecisionUsable();
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new AveHomeBoundaryUnverifiedError("unlisted", root, `${root} cannot be enumerated (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`, { cause: error });
    }
  }
  const candidates = (names ?? []).filter((name) => !isAveHomeReadReallowed([caseFoldForMatch(name)]));
  return { names, candidates, paths: [root, ...candidates.map(name => join(root, name))] };
}

type ProfileInspection = { names?: readonly string[]; facts: ReadonlyMap<string, WindowsPathFacts> };

/** Pin asynchronously for startup. Only expectations cross turns, never a projected permission. */
export async function prepareProfileChildren(signal?: AbortSignal): Promise<<T>(compose: () => T) => T> {
  signal?.throwIfAborted();
  const prepared = new Map<string, ProfileInspection>();
  for (const root of aveHomeReadBoundaryRoots().filter(isWindowsProfileChild)) {
    const { names, paths } = await withInspectedLocalRoute(root, () => profileListing(root));
    signal?.throwIfAborted();
    try {
      const facts = await pinWindowsBootPaths(paths, { signal });
      const inventory = new Map<string, WindowsPathFacts>();
      paths.forEach((path, i) => {
        const row = facts[i];
        if (row) inventory.set(path, row);
      });
      prepared.set(root, { names, facts: inventory });
    } catch (error) {
      signal?.throwIfAborted();
      throw new AveHomeBoundaryUnverifiedError("unlisted", root, `path facts are unavailable for ${paths.length} entries`, { cause: error });
    }
  }
  return compose => withLocalityDecision(() => {
    signal?.throwIfAborted();
    const scope = matcherMemo<ReadonlyMap<string, ProfileInspection>>(prepareProfileChildren);
    const previous = scope.get("startup");
    scope.set("startup", prepared);
    try { return compose(); }
    finally {
      if (previous) scope.set("startup", previous);
      else scope.delete("startup");
    }
  });
}

function projectAveHomeProfileChildren(roots: readonly string[]): ReadonlyMap<string, readonly string[]> {
  const children = new Map<string, string[]>();
  for (const root of roots) {
    const { names, candidates, paths } = profileListing(root);
    const [home, ...entries] = pinBoundaryFacts(root, paths, names);
    if (home === undefined) throw new AveHomeBoundaryUnverifiedError("unlisted", root, `${root} has no pinned path facts`);
    admitBoundaryEntry(home, root, root);
    if (home.exists === false && names === undefined) {
      children.set(caseFoldForMatch(resolve(root)), []);
      continue;
    }
    if (home.exists !== true || !home.directory || names === undefined) {
      throw new AveHomeBoundaryUnverifiedError("unlisted", root, `${root} changed or is not a directory during enumeration`);
    }
    children.set(caseFoldForMatch(resolve(root)), candidates.filter((name, index) => {
      const entry = entries[index];
      if (entry === undefined) throw new AveHomeBoundaryUnverifiedError("unlisted", root, `${join(root, name)} has no pinned path facts`);
      admitBoundaryEntry(entry, root, join(root, name));
      if (entry.exists !== true) throw new AveHomeBoundaryUnverifiedError("unlisted", root, `${join(root, name)} vanished during enumeration`);
      return entry.directory;
    }));
  }
  return children;
}

function admitBoundaryEntry(facts: WindowsPathFacts, home: string, path: string): void {
  if (facts.exists === null) throw new AveHomeBoundaryUnverifiedError("unlisted", home, `${path} cannot be pinned (the native walk stopped above it)`);
  if (admitWindowsReparse(facts) !== true) throw new AveHomeBoundaryUnverifiedError("link", home, `${path} is, or lies beneath, a link or reparse point`);
}

function pinBoundaryFacts(home: string, paths: readonly string[], names?: readonly string[]): readonly WindowsPathFacts[] {
  try {
    const prior = matcherMemo<ReadonlyMap<string, ProfileInspection>>(prepareProfileChildren).get("startup")?.get(home);
    if (prior && prior.names?.length === names?.length && !prior.names?.some((name, i) => name !== names?.[i])) {
      const current = verifyBootPins(paths, prior.facts);
      if (current.size === paths.length) return [...current.values()];
    }
    return pinWindowsPaths(paths);
  } catch (error) {
    throw new AveHomeBoundaryUnverifiedError("unlisted", home, `path facts are unavailable for ${paths.length} entries`, { cause: error });
  }
}

// A confined launch refused because a profile-child Ave home's read boundary cannot be projected; `reason` says whether a link or
// reparse point, or an unlistable home, caused it. Boot maps it to the AVE_HOME privacy refusal (aveHomeBoundaryFailure).
class AveHomeBoundaryUnverifiedError extends Error {
  readonly code = AVE_HOME_BOUNDARY_UNVERIFIED_ERROR_CODE;
  constructor(readonly reason: "link" | "unlisted", readonly home: string, detail: string, options?: ErrorOptions) {
    super(`sandbox: refusing confinement, the Ave home read boundary cannot be projected: ${detail}`, options);
    this.name = "AveHomeBoundaryUnverifiedError";
  }
}

// Each directory root, and each denied top-level child of a profile-child home.
function aveHomeReadBoundaryDenies(children: ReadonlyMap<string, readonly string[]> = aveHomeProfileChildren()): string[] {
  return [
    ...aveHomeReadBoundaryDirectoryRoots(),
    ...aveHomeReadBoundaryRoots().flatMap((root) => (children.get(caseFoldForMatch(resolve(root))) ?? []).map((name) => join(root, name))),
  ].map((path) => (process.platform === "win32" ? path.replace(/[\\/]+$/, "") + sep : path));
}

// The same denies as bare paths, for the composers that treat them as re-openable masks.
function aveHomeReadBoundaryMasks(): string[] {
  return aveHomeReadBoundaryDenies().map((path) => path.replace(/[\\/]+$/, ""));
}

// The Ave home root covering `path` when `path` is that root or lies outside every re-allowed child.
export function aveHomeReadBoundaryCovering(path: string): string | undefined {
  return withLocalityDecision(() => aveHomeReadBoundaryMatcher()(canonicalizePathForMatch(path), path));
}

function aveHomeReadBoundaryMatcher(dependency?: WindowsDependencyWorker, packageRoots: readonly string[] = []): (canonicalPath: string, path: string) => string | undefined {
  // The deepest root decides: an Ave home relocated beneath another spelling is judged by its own re-allowed children.
  const roots = aveHomeReadBoundaryRoots()
    .map((root) => ({ root, key: caseFoldForMatch(canonicalizePathForMatch(root)).replace(/\/+$/, "") }))
    .sort((left, right) => right.key.length - left.key.length);
  const { sessionId, mcpHome } = currentAveHomeBoundarySnapshot() ?? {};
  const selectedRoot = dependency && foldPath(dependency.pin.root);
  return (canonicalPath, path) => {
    const folded = caseFoldForMatch(canonicalPath);
    const owner = roots.find(({ key }) => folded === key || folded.startsWith(`${key}/`));
    if (owner === undefined) return undefined;
    if (folded === owner.key) return owner.root;
    const segments = folded.slice(owner.key.length + 1).split("/");
    // Match both spellings against the pin before NFC folding can conflate distinct Windows paths.
    const bound = selectedRoot && foldPath(path) === selectedRoot && foldPath(resolvePathForPolicy(path)) === selectedRoot ? dependency : undefined;
    const approvedHome = mcpHome && segments[0] === "mcp-profiles"
      && foldPath(path) === foldPath(mcpHome) && foldPath(resolvePathForPolicy(path)) === foldPath(mcpHome);
    const ownPackage = packageRoots.some(root => isWindowsPathAtOrUnder(path, root));
    if (!isAveHomeReadReallowed(segments, process.platform, bound, approvedHome === true, ownPackage)) return owner.root;
    // Beneath `worktrees` the ceiling row is open only to the session this composition is for, and only for the stage workspace it is bound to.
    return segments[0] === "worktrees" && !isBoundStageWorkspacePath(sessionId, resolvePathForPolicy(path)) ? owner.root : undefined;
  };
}

// Only builtin shell workloads receive primary saved-history read access. Per-command read denies replace the shared runtime floor, so this projection carries every other default deny as well as the grant's nested exclusions.
export function getBuiltinShellSessionReadPolicy(
  ...args: Parameters<typeof getBuiltinShellSessionReadPolicyInSnapshot>
): ReturnType<typeof getBuiltinShellSessionReadPolicyInSnapshot> {
  return withLocalityDecision(() => inAveHomeBoundarySnapshot(undefined, () => getBuiltinShellSessionReadPolicyInSnapshot(...args)));
}

function getBuiltinShellSessionReadPolicyInSnapshot(userDataDir = _baseTrustedSettings?.userDataDir, withholdSavedSessions = false): {
  readonly allowRead: readonly string[];
  readonly denyRead: readonly string[];
  readonly withheldSessionReadRoot?: string;
  /** User read denies that withhold the saved-session store, or part of it, from the macOS and Linux shell. */
  readonly sessionReadUserDenies: readonly { readonly rule: string; readonly whole: boolean; readonly certain: boolean }[];
} {
  const sessionPolicy = getConfiguredSessionReadPolicy();
  const sessionRoot = sessionPolicy.allowRead[0];
  const children = aveHomeProfileChildren();
  const floorDenies = getDefaultSensitiveDenyPaths(userDataDir, sessionRoot, true, children);
  const userDenies = _baseTrustedSettings?.denyRead ?? [];
  const otherDenies = [...floorDenies, ...userDenies];
  // Windows shell confinement keeps the saved-session store denied for every command.
  // Elsewhere, a session allowance must stay outside other protected namespaces and trusted custom denies.
  const withheldSessionReadRoot = withholdSavedSessions || windowsObligationsApply() ? sessionRoot : undefined;
  const floorCovers = sessionRoot !== undefined && readDenyCovering(floorDenies)(sessionRoot) !== undefined;
  const userCover = sessionRoot === undefined || withheldSessionReadRoot !== undefined ? undefined : userReadDenyCovering(userDenies)(sessionRoot);
  if (sessionRoot !== undefined && (withheldSessionReadRoot !== undefined || floorCovers || userCover !== undefined)) {
    return Object.freeze({
      allowRead: Object.freeze([]),
      denyRead: Object.freeze([...getDefaultSensitiveReadDenyPaths(userDataDir), ...userDenies]),
      ...(withheldSessionReadRoot === undefined ? {} : { withheldSessionReadRoot }),
      sessionReadUserDenies: Object.freeze(userCover === undefined || floorCovers ? [] : [{ rule: userCover.rule, whole: true, certain: userCover.certain }]),
    });
  }
  // The session root is a re-allowed child of the Ave home boundary, so the boundary joins after the carve check.
  return Object.freeze({
    allowRead: sessionPolicy.allowRead,
    denyRead: Object.freeze([...otherDenies, ...aveHomeReadBoundaryDenies(children), ...sessionPolicy.denyRead]),
    sessionReadUserDenies: Object.freeze(sessionRoot === undefined ? [] : userDenies
      .flatMap((rule) => {
        const inside = userDenyInside(rule, sessionRoot);
        return inside === undefined ? [] : [{ rule, whole: false, certain: inside === "certain" }];
      })),
  });
}

// Whether a user deny can match something strictly beneath `root`, so it withholds part of what a grant of `root` reads: a path
// under it, or a pattern rooted at or above it (`~/.ave/**/*.json`). A class matches one character, so it reads as `?`, or as any
// run when it may match a separator (it holds one, or is negated); the answer is "maybe" for any deny that holds a class.
function userDenyInside(entry: string, root: string): "certain" | "maybe" | undefined {
  const spelling = expandLeadingTilde(process.platform === "win32" ? expandWindowsEnvRefs(entry) : entry);
  const rootSegments = canonicalizePathForMatch(root).replace(/\/+$/u, "").split("/");
  const reachesWith = (widen: (match: string) => string): boolean => {
    const pattern = canonicalizePathForMatch(spelling.replace(/\[[^\]]*\]|[[\]]/g, widen)).split("/");
    const reaches = (pi: number, ri: number): boolean => {
      const segment = pattern[pi];
      if (segment === undefined) return false;
      if (ri === rootSegments.length) return true;
      const spanning = segment.indexOf("**");
      if (spanning >= 0) return compileGlobMatcher(`${segment.slice(0, spanning)}**`)(rootSegments[ri] ?? "");
      return compileGlobMatcher(segment)(rootSegments[ri] ?? "") && reaches(pi + 1, ri + 1);
    };
    return reaches(0, 0);
  };
  if (!reachesWith((match) => (/[/\\]|^\[[!^]/u.test(match) ? "**" : "?"))) return undefined;
  // Any class leaves what the deny withholds inexact in the shared grammar, wherever it sits.
  return /[[\]]/u.test(spelling) ? "maybe" : "certain";
}

export interface UserReadDeniesInside {
  /** Rules that name one path in the folder, with that path. */
  readonly literals: readonly { readonly rule: string; readonly path: string }[];
  /** Every pattern among the user's rules, wherever it may match. */
  readonly patterns: readonly string[];
}

/** The user's read deny at or above a path, or matching it. */
export function userReadDenyOver(path: string): string | undefined {
  return userReadDenyCovering(getUserReadDenies())(canonicalizePathForMatch(path))?.rule;
}

/** The user's read denies as they concern a program folder from the host's PATH, home references expanded. `closedBy` is a
 * pattern with a character class that may match in the folder: what such a class names is not known. */
export function userReadDeniesInside(folder: string): UserReadDeniesInside | { readonly closedBy: string } {
  const literals: { rule: string; path: string }[] = [];
  const patterns: string[] = [];
  for (const rule of getUserReadDenies()) {
    const path = expandLeadingTilde(expandWindowsEnvRefs(rule));
    const reaches = userDenyInside(rule, folder) !== undefined;
    if (isMxcReadPattern(rule)) {
      if ((reaches || !/^[a-z]:[\\/]/iu.test(path)) && /[[\]]/u.test(rule)) return { closedBy: rule };
      patterns.push(rule);
    } else if (reaches) literals.push({ rule, path });
  }
  return { literals, patterns };
}

export function getUnattendedPathReadRoots(homes: readonly string[], path: string, floor = getProtectedReadDenyPaths()): string[] {
  return withLocalityDecision(() => {
    const floorCovers = protectedReadDenyMatcher(floor);
    const physicalHomes = homes.flatMap(home => {
      const physical = tryNativeRealpath(home);
      return physical === undefined ? [] : [physical];
    });
    const insideHome = (roots: readonly string[], path: string): boolean => roots.some(root => {
      const child = relativeNativePath(root, path);
      return child !== undefined && child !== "";
    });
    const lexicalHomes = homes.map(home => resolve(home));
    const roots = new Set<string>();
    for (const candidate of path.split(delimiter)) {
      if (!isAbsolute(candidate) || !insideHome(lexicalHomes, resolve(candidate))) continue;
      try {
        const local = admitLocalRoute(candidate).verdict;
        const physical = localFs.realpathNative(local);
        if (!insideHome(physicalHomes, physical) || !localFs.stat(local).isDirectory()) continue;
        if (floorCovers(candidate) || floorCovers(physical) || floor.some(deny => userDenyInside(deny, physical))) continue;
        if (aveHomeReadBoundaryCovering(physical) !== undefined) continue;
        roots.add(physical);
      } catch {
        // An unverified PATH entry opens no read root.
      }
    }
    return [...roots];
  });
}

// The user-deny notices already shown, per session setup and Ave session: each rule is named once per read it withholds from.
const shownUserDenyNotices = new WeakMap<object, Set<string>>();

function firstUserDenyNotice(scope: string, rule: string): boolean {
  if (_baseTrustedSettings === undefined) return false;
  const shown = shownUserDenyNotices.get(_baseTrustedSettings) ?? new Set<string>();
  shownUserDenyNotices.set(_baseTrustedSettings, shown);
  const key = `${currentAveHomeBoundarySnapshot()?.sessionId ?? ""}\u0000${scope}\u0000${rule}`;
  if (shown.has(key)) return false;
  shown.add(key);
  return true;
}

function sessionReadUserDenyNotices(root: string | undefined, denies: readonly { readonly rule: string; readonly whole: boolean; readonly certain: boolean }[]): string[] {
  if (root === undefined) return [];
  return denies.filter(({ rule }) => firstUserDenyNotice(root, rule)).map(({ rule, whole, certain }) =>
    t(!whole ? (certain ? "sandboxPolicy.sessionReadUserDenyPart" : "sandboxPolicy.sessionReadUserDenyPartMaybe")
      : certain ? "sandboxPolicy.sessionReadUserDenyWhole" : "sandboxPolicy.sessionReadUserDenyMaybe", { rule, path: root }));
}

/** The user's read denies inside a host pierce (plugin certs, hooks, workers, host API): the pierce stays and only what each
 * matches is withheld. Each is named once per session and `owner` (a plugin, or the wrap itself); the saved-session root has its own notice. */
export function userDenyInsidePierceNotices(pierces: readonly string[], owner = ""): string[] {
  return withLocalityDecision(() => {
    const sessionRoot = getConfiguredSessionReadPolicy().allowRead[0];
    const userDenies = getUserReadDenies();
    return pierces
      .filter((pierce) => sessionRoot === undefined || canonicalizePathForMatch(pierce) !== canonicalizePathForMatch(sessionRoot))
      // A deny that covers the pierce refuses the launch instead.
      .flatMap((pierce) => userDenies.flatMap((rule) => {
        const inside = userDenyInside(rule, pierce);
        if (inside === undefined || userReadDenyCovering([rule])(canonicalizePathForMatch(pierce)) !== undefined) return [];
        if (!firstUserDenyNotice(`${owner}\u0000${pierce}`, rule)) return [];
        return [t(inside === "certain" ? "sandboxPolicy.pierceUserDenyPart" : "sandboxPolicy.pierceUserDenyPartMaybe", { rule, path: pierce })];
      }));
  });
}

// Compose broad invocation reads while retaining protected host/private paths. `sandboxHome` is the invocation's own sandbox HOME. The sandbox private roots are read-denied like the rest of the floor, and a read grant under them is dropped — a working directory there must not reopen another process's HOME — except the invocation's own HOME and what is inside it.
export function getBuiltinShellReadPolicy(
  readPaths: readonly string[],
  hostHome: string | undefined,
  sandboxHome?: string,
  boundarySnapshot?: AveHomeBoundarySnapshot,
  backend?: "mxc",
  /** Install folders among `readPaths` that an unattended shell reads too, inside the home folder that is closed to it. */
  runtimeFolders: readonly string[] = [],
): {
  readonly allowRead: readonly string[];
  readonly denyRead: readonly string[];
  // The saved-session grant, the one read the shell holds inside the floor.
  readonly floorPierces: readonly string[];
  readonly withheldSessionReadRoot?: string;
  /** Lines for the command's result: a user's deny over the saved-session store, named once per session. */
  readonly policyNotices: readonly string[];
} {
  void hostHome;
  return withLocalityDecision(() => inAveHomeBoundarySnapshot(boundarySnapshot, () => composeBuiltinShellReadPolicy(readPaths, sandboxHome, backend, runtimeFolders)));
}

function composeBuiltinShellReadPolicy(readPaths: readonly string[], sandboxHome: string | undefined, backend: "mxc" | undefined, runtimeFolders: readonly string[]): ReturnType<typeof getBuiltinShellReadPolicy> {
  const profile = unattendedShellProfileOf(currentAveHomeBoundarySnapshot()?.sessionId);
  if (profile && backend !== "mxc") throw new Error("Unattended shell requires a container");
  const sessions = getBuiltinShellSessionReadPolicyInSnapshot(undefined, profile !== undefined);
  const privateRoots = appOwnedSandboxPrivateRoots();
  // On Windows the HOME must be one this process created and still holds, not merely a path of that shape.
  const held = sandboxHome !== undefined && (process.platform !== "win32" || liveSandboxProcessHomes.has(sandboxHome));
  const ownHome = held ? canonicalizePathForMatch(sandboxHome) : undefined;
  const nativeOwnHome = profile && held ? tryNativeRealpath(sandboxHome) : undefined;
  // Refusing saved-session access restates private roots too. Those roots still
  // allow this invocation's own HOME; an explicit protected deny keeps priority.
  const protectedDenies = new Set(getProtectedReadDenyPaths());
  const boundaryDenies = new Set(aveHomeReadBoundaryDenies());
  // A user's deny withholds a read only where it can match; the host floor keeps its own reading.
  const userDenies = new Set(getUserReadDenies());
  const floorDenyCovering = readDenyCovering(sessions.denyRead.filter((denied) =>
    !userDenies.has(denied) && (!privateRoots.includes(denied) || protectedDenies.has(denied)) && !boundaryDenies.has(denied)));
  const userDenyCovering = userReadDenyCovering([...userDenies]);
  const sessionDenyCovering = (path: string): string | undefined => floorDenyCovering(path) ?? userDenyCovering(path)?.rule;
  const privateRootCovering = readDenyCovering(privateRoots);
  const boundaryCovering = aveHomeReadBoundaryMatcher();
  const homeDenies = profile?.readDenyRoots ?? [];
  // Keep filesystem denies for known host configs alongside the container environment's system-config suppression.
  const systemGitConfig = process.env.GIT_CONFIG_SYSTEM;
  const gitDenies = profile ? [...defaultSystemGitConfigPaths(),
    ...(systemGitConfig && isAbsolute(systemGitConfig) ? [systemGitConfig] : [])] : [];
  const gitDenyCovering = readDenyCovering(gitDenies);
  const canonicalHomes = homeDenies.map(home => caseFoldForMatch(canonicalizePathForMatch(home)));
  const underHome = readDenyCovering(homeDenies);
  const ambientReads = profile ? readPaths.filter(path =>
    path === sandboxHome || runtimeFolders.includes(path) || underHome(canonicalizePathForMatch(path)) === undefined) : readPaths;
  const allowRead = [...ambientReads, ...sessions.allowRead, ...(profile?.readRoots ?? [])].filter((path) => {
    const resolved = canonicalizePathForMatch(path);
    const key = caseFoldForMatch(resolved);
    if (canonicalHomes.includes(key)) return false;
    if (profile?.toolchainReadRoots?.includes(path) && tryNativeRealpath(path) !== path) return false;
    if (gitDenyCovering(resolved) !== undefined) return false;
    // An explicit working directory must not reopen protected user data or a custom deny when removing a broader ancestor changes native rule order.
    if (sessionDenyCovering(resolved) !== undefined) return false;
    // Inside the Ave home only a re-allowed child is granted.
    if (boundaryCovering(resolved, path) !== undefined) return false;
    const insideOwnHome = profile
      ? nativeOwnHome !== undefined && relativeNativePath(nativeOwnHome, resolvePathForPolicy(path)) !== undefined
      : ownHome !== undefined && (resolved === ownHome || resolved.startsWith(`${ownHome}/`));
    if (!insideOwnHome && privateRootCovering(resolved) !== undefined) return false;
    return true;
  });
  // The container can state the full home boundary without the profile-wide side effects of an ACL stamp.
  const denyRead = Object.freeze([...sessions.denyRead, ...privateRoots, ...homeDenies, ...gitDenies, ...(backend === "mxc" ? aveHomeReadBoundaryRoots() : [])]);
  return Object.freeze({
    allowRead: Object.freeze(allowRead),
    denyRead,
    floorPierces: sessions.allowRead,
    ...(sessions.withheldSessionReadRoot === undefined ? {} : { withheldSessionReadRoot: sessions.withheldSessionReadRoot }),
    policyNotices: Object.freeze(sessionReadUserDenyNotices(getConfiguredSessionReadPolicy().allowRead[0], sessions.sessionReadUserDenies)),
  });
}

// The protected read-deny floor every wrap is held to: the sensitive paths, the exact user data directory the sandbox was configured with, and the trusted custom denies. Two things restated with it are not part of it: a configured session read exceptions, and the sandbox private roots (appOwnedSandboxPrivateRoots), under which every wrap is granted its own temp directory and HOME by design.
function getProtectedReadDenyPaths(
  userDataDir = _baseTrustedSettings?.userDataDir,
  customDenies = _baseTrustedSettings?.denyRead,
): readonly string[] {
  return [...getDefaultSensitiveDenyPaths(userDataDir), ...(customDenies ?? [])];
}

/**
 * The read boundaries of a macOS or Linux holder. A hook that starts in the folder of the person's hooks pierces that folder's
 * own row; the Ave home above it stays closed. No other pierce opens a row here.
 */
export function holderReadBoundaries(floorPierces: readonly string[]): string[] {
  const rows = getDefaultSensitiveReadDenyPaths();
  return [...(floorPierces.some((path) => isSameHooksDir(path)) ? rows.filter((path) => !isSameHooksDir(path)) : rows),
    ...aveHomeReadBoundaryRoots(), ...appOwnedSandboxPrivateRoots()];
}

// The MXC admitted rank uses this floor to withhold reads under protected paths
// and recognize the reviewed exceptions carried by the policy.
/**
 * The floors every macOS holder profile restates, whatever its caller asked for (`seatbelt-holder-launch.ts`): the
 * sensitive read floor, the Ave home's read boundary and the sandbox private roots as read boundaries a holder's own
 * grant may re-open beneath, the protected read floor as secrets, the user's own read denies, and the sensitive write
 * floor. The write-root protections are added per start from the holder's write roots.
 */
export function seatbeltHolderFloorRows(floorPierces: readonly string[] = []): readonly PolicyFloorRow[] {
  const userDenies = getUserReadDenies();
  return Object.freeze([
    ...holderReadBoundaries(floorPierces)
      .map((path) => policyFloorRow(path, "denied", "read-boundary", false)),
    ...getProtectedReadDenyFloor().filter((path) => !userDenies.includes(path)).map((path) => policyFloorRow(path, "denied", "secrets", false)),
    ...userDenies.map((path) => policyFloorRow(path, "denied", "user-deny", false)),
    ...getDefaultSensitiveWriteDenyEntries().map((entry) =>
      policyFloorRow(typeof entry === "string" ? entry : entry.path, "ro", "protected-name", typeof entry !== "string")),
  ]);
}

export function getProtectedReadDenyFloor(): readonly string[] {
  return getProtectedReadDenyPaths();
}

/**
 * What the main process itself never opens for a renderer preview or a document observation: the protected read floor
 * and every Ave process's container runtime root, whose instance lock files an open and close in this process would
 * release on Linux.
 */
export function getHostReadDenyFloor(): readonly string[] {
  return [...getProtectedReadDenyPaths(), mxcRuntimeRootFloorPath()];
}

/** The settings object in force. A new one stands for every change of policy. */
export function getSandboxPolicySettings(): Pick<TrustedSandboxSettings, "userDataDir" | "denyRead" | "denyWrite"> | undefined {
  return _baseTrustedSettings;
}

/** The read denies the user configured, which no host pierce covers. */
export function getUserReadDenies(): readonly string[] {
  return _baseTrustedSettings?.denyRead ?? [];
}

export function getUserWriteDenies(): readonly FilesystemPathEntry[] {
  return _baseTrustedSettings?.denyWrite ?? [];
}

// The protected read deny covering `path`, if any. A plugin's chosen directory is refused when one does: its read half would re-allow the deny on every platform, and on Linux its write half would too.
export function protectedReadDenyCovering(path: string, floor: readonly FilesystemPathEntry[] = getProtectedReadDenyPaths()): string | undefined {
  return protectedReadDenyMatcher(floor)(path);
}

// protectedReadDenyCovering for many paths against one floor: each entry compiles once, not once per path and ancestor.
export function protectedReadDenyMatcher(floor: readonly FilesystemPathEntry[] = getProtectedReadDenyPaths()): (path: string) => string | undefined {
  const covering = readDenyCovering(floor);
  return (path) => withLocalityDecision(() => covering(canonicalizePathForMatch(path)));
}

// Keep write roots from reopening reads the floor denies. Seatbelt keeps a write grant write-only, but bubblewrap grants a write by binding the host directory read-write over the deny's tmpfs mask, which exposes everything under it. So on Linux a write root covered by the floor is not granted, for every wrap: the user's shell, plugin children and workers, bundled hooks, MCP stdio servers and the terminal all reach the sandbox runtime through the shared config that buildSandboxConfig builds. macOS keeps the root, since the grant stays write-only there. Ordinary working trees remain writable.
function writeRootsOutsideReadDenies(roots: readonly string[], floor: readonly string[]): string[] {
  if (process.platform !== "linux") return [...roots];
  return withholdUnder(roots, floor, [], "write root");
}

// The only reads a wrap may ask to hold inside the floor: the configured saved-session root and a host directory catalog row that pierces the floor. The folder of the person's hooks and files in it are checked separately when a wrap names its pierces. A ceiling, not a grant — each wrap names its own in `floorPierces`.
function floorPierceCeiling(): string[] {
  return [...getConfiguredSessionReadPolicy().allowRead, ...hostDirectoryFloorPierces()]
    .map((path) => canonicalizePathForMatch(path));
}

// The hook directory itself, for a hook that starts there, and regular files physically beneath it can pierce its read floor.
function isHookFolderRead(path: string): boolean {
  const canonical = resolve(canonicalizePathForMatch(path));
  const root = caseFoldForMatch(resolve(canonicalizePathForMatch(defaultHooksDir())));
  if (caseFoldForMatch(canonical) === root) return true;
  if (!caseFoldForMatch(canonical).startsWith(`${root}${sep}`)) return false;
  try {
    // The canonical spelling can be opaque or lexical; only a proven local route is looked up.
    return withLocalityDecision(() => localFs.lstat(admitLocalRoute(canonical).verdict)?.isFile() === true);
  } catch {
    return false;
  }
}

// An `allowRead` entry re-allows inside a covering deny on both platforms, so one under the floor re-opens it. It is not granted unless it lies inside one of this wrap's own `floorPierces`. A wrap's own temp directory and HOME sit under the private roots, which are not floor. A pierce outside the ceiling is a composer bug and fails the wrap.
function readGrantsOutsideReadDenies(
  grants: readonly string[],
  floor: readonly string[],
  floorPierces: readonly string[],
  userDenies: readonly string[] = getUserReadDenies(),
  dependency?: WindowsDependencyWorker,
  packageRoots?: readonly string[],
): string[] {
  const ceiling = floorPierceCeiling();
  for (const pierce of floorPierces) {
    if (!ceiling.includes(canonicalizePathForMatch(pierce)) && !isHookFolderRead(pierce)) {
      throw new Error(`sandbox: ${pierce} is not a read the host lets re-open the protected floor`);
    }
  }
  // A pierce re-opens only host floor rows: a user's deny at, above or matching it refuses the launch.
  const userCovering = userReadDenyCovering(userDenies);
  for (const pierce of floorPierces) {
    const cover = userCovering(canonicalizePathForMatch(pierce));
    if (cover !== undefined) throw (cover.certain ? userDenyCoversPierce : userDenyMayCoverPierce)(cover.rule, pierce);
  }
  return withholdUnder(grants, floor, floorPierces, "read grant", (path) => userCovering(path)?.rule, dependency, packageRoots);
}

// The user's read denies judged as the package reads them: home references expanded, and on Windows only the home variables, as
// the package does. A character class has no reading in the shared grammar, so it is read as any run, which can only widen the
// match: no match means the deny cannot cover the path, and a match means it may (`certain: false`). The floor keeps its own
// stricter matcher, where a class covers everything: it only withholds, never refuses.
export function userReadDenyCovering(denied: readonly FilesystemPathEntry[]): (canonicalPath: string) => { readonly rule: string; readonly certain: boolean } | undefined {
  const matchers = denied.map((entry) => {
    if (typeof entry !== "string") {
      const literal = canonicalizePathForMatch(entry.path).replace(/\/+$/, "");
      return { rule: entry.path, certain: true, match: (candidate: string) => candidate === literal };
    }
    const spelling = expandLeadingTilde(process.platform === "win32" ? expandWindowsEnvRefs(entry) : entry);
    const certain = !/[[\]]/.test(spelling);
    const widened = certain ? spelling : spelling.replace(/\[[^\]]*\]|[[\]]/g, "**");
    return { rule: entry, certain, match: compileGlobMatcher(canonicalizePathForMatch(widened)) };
  });
  return (canonicalPath) => {
    const candidates: string[] = [];
    for (let candidate = canonicalPath; ; candidate = dirname(candidate)) {
      candidates.push(candidate);
      if (dirname(candidate) === candidate) break;
    }
    let uncertain: { readonly rule: string; readonly certain: boolean } | undefined;
    for (const { rule, certain, match } of matchers) {
      if (!candidates.some((candidate) => match(candidate) || match(`${candidate}/`))) continue;
      if (certain) return { rule, certain };
      uncertain ??= { rule, certain };
    }
    return uncertain;
  };
}

function withholdUnder(
  paths: readonly string[],
  floor: readonly string[],
  pierces: readonly string[],
  kind: string,
  userCovering: (canonicalPath: string) => string | undefined = () => undefined,
  dependency?: WindowsDependencyWorker,
  packageRoots?: readonly string[],
): string[] {
  const canonicalPierces = pierces.map((pierce) => canonicalizePathForMatch(pierce));
  const floorCovering = paths.length === 0 ? () => undefined : readDenyCovering(floor);
  // The Ave home boundary is a ceiling over every wrap: a grant there re-opens the root deny unless it is a re-allowed child.
  const boundaryCovering = paths.length === 0 ? () => undefined : aveHomeReadBoundaryMatcher(dependency, packageRoots);
  return paths.filter((path) => {
    const resolved = canonicalizePathForMatch(path);
    const user = userCovering(resolved);
    const denied = user ?? floorCovering(resolved) ?? boundaryCovering(resolved, path);
    if (denied === undefined) return true;
    if (user === undefined && canonicalPierces.some((pierce) => resolved === pierce || resolved.startsWith(`${pierce}/`))) return true;
    // Withheld silently, a later EACCES/EROFS/ENOENT in the child would have no visible cause.
    log.debug({ path, deny: denied }, `sandbox: ${kind} withheld under the protected read floor`);
    return false;
  });
}

// readDenyCoversPath over a fixed list: the first entry, in list order, that covers a path. Each entry is canonicalized and compiled once per call of this function instead of once per tested path and ancestor, so a check of P paths against D entries costs D compiles, not P x D x depth.
function readDenyCovering(denied: readonly FilesystemPathEntry[]): (canonicalPath: string) => string | undefined {
  // Compiled on first use. The top folder asks every entry; a folder below asks only those before its parent's answer.
  const matcherOwner = {};
  // Each Windows judgment owns its own ancestor observations, including missing parents.
  const canonicalize = process.platform === "win32" ? createPathCanonicalizer() : canonicalizePathForMatch;
  const matcher = (index: number, entry: FilesystemPathEntry): (candidate: string) => boolean => {
    const matchers = matcherMemo<(candidate: string) => boolean>(matcherOwner);
    const key = String(index);
    let match = matchers.get(key);
    if (match === undefined) {
      if (typeof entry === "string") {
        match = compileGlobMatcher(canonicalize(expandLeadingTilde(entry)));
      } else {
        const literal = canonicalize(entry.path).replace(/\/+$/, "");
        match = candidate => candidate === literal;
      }
      matchers.set(key, match);
    }
    return match;
  };
  const closes = (index: number, folder: string): boolean => {
    const entry = denied[index] as FilesystemPathEntry;
    if (typeof entry === "string" && (/[[\]]/.test(entry) || (process.platform === "win32" && entry.includes("%")))) return true;
    const match = matcher(index, entry);
    return match(folder) || match(`${folder}/`);
  };
  const answersOwner = {};
  // The first entry, in list order, that closes this path or a folder above it; `denied.length` if none does. The paths of
  // one list share their folders, so each folder is tested once.
  const firstClosing = (path: string, answers: Map<string, number>): number => {
    const known = answers.get(path);
    if (known !== undefined) return known;
    const parent = dirname(path);
    const above = parent === path ? denied.length : firstClosing(parent, answers);
    let index = 0;
    while (index < above && !closes(index, path)) index += 1;
    answers.set(path, index);
    return index;
  };
  return (canonicalPath) => withLocalityDecision(() => {
    const entry = denied[firstClosing(canonicalPath, matcherMemo<number>(answersOwner))];
    return typeof entry === "object" ? entry.path : entry;
  });
}

// Use the shared policy grammar; unrepresented runtime patterns keep the deny.

function sensitiveDenyHomes(): string[] {
  return policyHomeAnchors();
}

// The Electron userData dirs to deny: the exact dir when a trusted caller provides it; otherwise derived from each policy home and the platform layout, without a desktop runtime import — safe for any non-renderer context. On win32 each carries its trailing separator so the deny is never materialized as an empty file.
function electronUserDataDirs(userDataDir: string | undefined, homes: readonly string[]): string[] {
  if (userDataDir !== undefined) {
    return [process.platform === "win32" ? userDataDir.replace(/[/\\]+$/, "") + sep : userDataDir];
  }
  return homes.map((home) =>
    (process.platform === "darwin"
      ? join(home, "Library", "Application Support", "Ave")
      : process.platform === "win32"
        ? join(home, "AppData", "Roaming", "Ave") + sep
        : join(
            // Linux: honor XDG_CONFIG_HOME, mirroring Electron's own resolution.
            process.env.XDG_CONFIG_HOME ?? join(home, ".config"),
            "Ave",
          )));
}


// The directories among the write-persistence denies (see getDefaultSensitiveWriteDenyPaths).
function writePersistenceDirectories(homes: readonly string[]): string[] {
  return [
    ...homes.flatMap((home) => [
      join(home, ".config"),
      join(home, "Library", "LaunchAgents"),
      join(home, ".npm", "_logs"),
      join(home, ".claude", "debug"),
    ]),
    ...(process.platform === "win32" ? [legacyHelperWriteDenyPath()] : []),
  ];
}

// The Windows user profile, or undefined when it cannot be resolved. A drive root or other non-home value is rejected: treating `C:\` as the profile would prune every deny on the drive that no grant overlaps.
function windowsProfileHome(): string | undefined {
  let home: string;
  try {
    home = homedir();
  } catch {
    return undefined;
  }
  return isHomeAnchor(home, process.platform) ? home : undefined;
}

function windowsMachineRoots(): string[] {
  const drive = process.env.SystemDrive ?? "C:";
  return [
    process.env.ProgramData ?? "C:\\ProgramData",
    process.env.ProgramFiles ?? `${drive}\\Program Files`,
    process.env["ProgramFiles(x86)"] ?? `${drive}\\Program Files (x86)`,
    process.env.ProgramW6432, process.env.CommonProgramFiles,
    process.env["CommonProgramFiles(x86)"], process.env.CommonProgramW6432,
    process.env.SystemRoot ?? process.env.windir ?? `${drive}\\Windows`, process.env.windir,
  ].filter((path): path is string => Boolean(path));
}

/** Plugin envelopes name literal directories. Native path resolution stays at pinned admission. */
export function assertWindowsPluginGrantRequests(read: readonly string[], write: readonly string[]): void {
  for (const path of [...read, ...write]) {
    const spelling = classifyWindowsSpelling(path, "win32");
    if (spelling.kind !== "local-drive" || spelling.driveAlias !== undefined) {
      throw new Error(`Windows filesystem grant requires a literal local absolute path: ${path}`);
    }
  }
  assertWindowsMachineRootWriteGrants(write, path => foldCanonicalPathSeparators(win32.resolve(path)));
}

function assertWindowsMachineRootWriteGrants(
  grants: readonly (string | ExpandedWindowsGrant)[],
  canonicalize = canonicalizePathForMatch,
): void {
  if (process.platform !== "win32") return;
  const machineRoots = windowsMachineRoots();
  for (const grant of grants) {
    // Preserve requested pattern breadth as well as pinned literal identity. A `**` tail also matches its base.
    const base = typeof grant === "string" ? grant : windowsGrantBase(grant);
    const patternTail = typeof grant === "string" ? undefined : grant.patternTail;
    for (const root of machineRoots) {
      if (!isGrantPathWithin(base, root, canonicalize)) continue;
      if (patternTail === undefined || !isGrantPathWithin(root, base, canonicalize) || patternTail.includes("**")) {
        throw new Error(`Windows write grant ${typeof grant === "string" ? grant : grant.original} contains machine root ${root}`);
      }
    }
  }
}

function windowsDenyTargetKey(path: string): string {
  return resolve(path).replace(/[\\/]+$/, "").toLowerCase();
}

const windowsAbsentDenyWarnings = new Set<string>();
const windowsDenyStatWarnings = new Set<string>();
function expandedWindowsDenyGrants(
  grants: readonly FilesystemPathEntry[],
  profile: string | undefined,
  preserveLiterals = false,
): string[] {
  // Match runtime home expansion before judging whether a deny is disjoint.
  return grants.flatMap((entry) => {
    if (preserveLiterals && typeof entry !== "string") return [entry.path];
    const raw = expandWindowsEnvRefs(typeof entry === "string" ? entry : entry.path);
    const grant = profile === undefined ? raw : raw === "~" ? profile : /^~[\\/]/.test(raw) ? profile + raw.slice(1) : raw;
    if (typeof entry !== "string" && entry.literal) return [grant];
    const spelling = stripExtendedPathPrefix(grant);
    const uncertain = /[\0%]|~\d+(?:\.|[\\/]|$)/.exec(spelling);
    const pattern = containsGlobCharsWin(spelling) ? /[*?]/.exec(spelling) : null;
    const boundary = Math.min(uncertain?.index ?? spelling.length, pattern?.index ?? spelling.length);
    if (boundary === spelling.length) return [grant];
    const prefix = spelling.slice(0, boundary);
    // An unresolved pattern can reach its static directory, never every unrelated row.
    return [grant, /[\\/]$/.test(prefix) ? prefix : dirname(prefix)];
  });
}

// Stamping changes parent DACLs; never stamp the profile root for a disjoint read deny.
function sandboxDenyRequest<T extends FilesystemPathEntry>(
  entries: readonly T[],
  grants: readonly FilesystemPathEntry[],
  writeGrants: readonly FilesystemPathEntry[],
  kind: "read" | "write",
  sources?: { user?: readonly FilesystemPathEntry[] | undefined; product?: readonly FilesystemPathEntry[] | undefined },
): ObligationRequest {
  const user = new Set(sources?.user?.map(filesystemDenyEntryKey));
  const product = new Set(sources?.product?.map(filesystemDenyEntryKey));
  const sourceOf = (entry: T): ObligationSource => {
    const key = filesystemDenyEntryKey(entry);
    return user.has(key) ? "settings" : product.has(key) ? "per-command" : "floor";
  };
  const spelling = (entry: FilesystemPathEntry) => typeof entry === "string" ? entry : { path: entry.path, literal: true as const };
  const denyRows = entries.map(entry => {
    const source = sourceOf(entry);
    const raw = spelling(entry);
    const absoluteFloor = source === "floor" && typeof raw === "string" && /^[a-z]:[\\/]/i.test(raw) && !/[*?]/u.test(raw);
    return {
      spelling: absoluteFloor ? { path: raw, literal: true as const } : raw,
      polarity: { effect: "deny" as const, access: kind },
      source,
    };
  });
  let home: string | undefined;
  try { home = homedir(); } catch { /* No profile root to withhold. */ }
  // A pattern's base is never widened over a grant, so patterns bring the grants along; an unproven grant
  // is not refused here.
  const patterned = denyRows.some(({ spelling }) => typeof spelling === "string" && /[*?[\]]/u.test(spelling));
  const grantRows = patterned
    ? [...new Map((kind === "read" ? grants : writeGrants).map(entry => [(typeof entry === "string" ? entry : entry.path).toLowerCase(), entry])).values()]
    : [];
  return {
    purpose: "sandbox-config", principal: "os-sandbox",
    unstampableRoots: home === undefined ? [] : [home],
    rows: [
      ...grantRows.map(entry => ({
        spelling: spelling(entry), polarity: { effect: "allow" as const, access: kind }, source: "settings" as const,
      })),
      ...denyRows,
    ],
  };
}

function windowsDenyTargets<T extends FilesystemPathEntry>(
  watches: SandboxWatchPublication[],
  entries: readonly T[],
  userDataDir: string | undefined,
  grants: readonly FilesystemPathEntry[],
  writeGrants: readonly FilesystemPathEntry[],
  kind: "read" | "write",
  sources?: { user?: readonly FilesystemPathEntry[] | undefined; product?: readonly FilesystemPathEntry[] | undefined },
  requiredWriteDenies?: ReadonlySet<string>,
): (T | string)[] {
  if (process.platform !== "win32") return [...entries];
  const posixRooted = posixOnlyDenyPaths();
  entries = entries.filter(entry => typeof entry !== "string" || !posixRooted.has(entry));
  // Every deny is admitted before any later lookup reads it; one the backend cannot enforce refuses confinement. The
  // rows that follow are the admitted objects' final paths, never the spellings that named them.
  let admissions: Map<string, WindowsAdmission> | undefined;
  const retainedByOrigin = new Set<string>();
  if (windowsObligationsApply()) {
    admissions = new Map();
    const set = admitObligations(sandboxDenyRequest(entries, grants, writeGrants, kind, sources));
    requireEnforceable(set);
    const inputBySpelling = new Map(entries.map(entry => [typeof entry === "string" ? entry : entry.path, entry]));
    const collapsed = new Map<string, { entry: T; priority: number }>();
    // A missing object any row names as a directory stays a directory, whichever spelling survives the collapse.
    const directoryHinted = new Set<string>();
    for (const obligation of consumeObligations(set, "sandbox-config")) {
      if (obligation.polarity.effect !== "deny") continue;
      const target = obligation.directory && obligation.kind === "missing" ? `${obligation.target}\\` : obligation.target;
      const key = admissionKey(target);
      if (target.endsWith("\\")) directoryHinted.add(key);
      const priority = obligation.origin.kind === "user" ? 2 : obligation.origin.kind === "product" ? 1 : 0;
      if ((collapsed.get(key)?.priority ?? -1) > priority) continue;
      const entry = inputBySpelling.get(obligation.origin.row);
      if (entry === undefined) throw new Error("Windows deny admission has no input row");
      const projected = (typeof entry === "string" ? target : { ...(entry as Exclude<FilesystemPathEntry, string>), path: target }) as T;
      collapsed.set(key, { entry: projected, priority });
      // An absent row is never stamped, whatever named it: the stamp would create it. It is watched like any absent row.
      if (priority > 0 && obligation.kind !== "missing") retainedByOrigin.add(key);
      admissions.set(key, {
        kind: obligation.kind, ...(obligation.identity === null ? {} : { volumeSerial: obligation.identity.volumeSerial, fileId: obligation.identity.fileId }),
      });
    }
    entries = [...collapsed].map(([key, { entry }]) => {
      const path = typeof entry === "string" ? entry : entry.path;
      if (!directoryHinted.has(key) || path.endsWith("\\")) return entry;
      return (typeof entry === "string" ? `${path}\\` : { ...(entry as Exclude<FilesystemPathEntry, string>), path: `${path}\\` }) as T;
    });
  }
  const retain = (entry: FilesystemPathEntry): boolean =>
    retainedByOrigin.has(admissionKey(typeof entry === "string" ? entry : entry.path));
  // Reuse folded canonical identities only within this deny decision; the next rebuild observes filesystem changes again.
  const foldedCanonicalPaths = new Map<string, string>();
  const foldedCanonical = (path: string): string => {
    const known = foldedCanonicalPaths.get(path);
    if (known !== undefined) return known;
    const canonical = admissions?.has(admissionKey(path))
      ? toForwardSlashes(path)
      : canonicalizePathForMatch(path);
    const folded = caseFoldForMatch(canonical);
    foldedCanonicalPaths.set(path, folded);
    return folded;
  };
  const grantWithin = (root: string, path: string): boolean =>
    withLocalityDecision(() => isCanonicalPathWithin(foldedCanonical(root), foldedCanonical(path)));
  let machineRoots: readonly string[] | undefined;
  try {
    const roots = windowsMachineRoots();
    if (!roots.some(root => /[\0*?[\]%]|~\d+(?:\.|[\\/]|$)/.test(stripExtendedPathPrefix(root)))) {
      machineRoots = roots.map(root => foldedCanonical(root).replace(/\/+$/, ""));
    }
  } catch {
    // An unproven machine-root identity must never remove a deny.
  }
  // Only the OS profile qualifies for omission; a HOME elsewhere or an unresolved profile keeps every row.
  const profile = windowsProfileHome();
  const expandedGrants = expandedWindowsDenyGrants(grants, profile);
  const expandedWriteGrants = expandedWindowsDenyGrants(writeGrants, profile, kind === "write");
  const keepTarget = (entry: T, path: string): boolean => {
    const admission = admissions?.get(admissionKey(path));
    return keepWindowsDenyTarget(watches, entry, path, expandedWriteGrants, grantWithin,
      admission === undefined ? undefined : admission.kind !== "missing",
      requiredWriteDenies?.has(windowsDenyTargetKey(path)) ?? false);
  };
  const retainedMachineRows = new Set<T>();
  const expandedPaths = new Map<T, string>();
  entries = entries.filter((entry) => {
    const raw = typeof entry === "string" ? entry : entry.path;
    const path = admissions !== undefined ? raw
      : stripExtendedPathPrefix(kind === "write" && typeof entry !== "string" ? raw : expandWindowsEnvRefs(expandLeadingTilde(raw)));
    expandedPaths.set(entry, path);
    if (retain(entry)) return true;
    try {
      if (machineRoots === undefined) {
        retainedMachineRows.add(entry);
        return true;
      }
      const identity = foldedCanonical(path);
      const containingRoots = machineRoots.filter(root => isCanonicalPathWithin(root, identity));
      if (containingRoots.length === 0) return true;
      const retained = kind === "read" || /[\0*?[\]%]|~\d+(?:\.|[\\/]|$)/.test(stripExtendedPathPrefix(path))
        || !containingRoots.some((root) =>
          !expandedGrants.some((grant) => {
            const foldedGrant = foldedCanonical(grant);
            return (isCanonicalPathWithin(foldedGrant, identity) || isCanonicalPathWithin(identity, foldedGrant))
              && !isCanonicalPathWithin(foldedGrant, root);
          }));
      if (retained) retainedMachineRows.add(entry);
      return retained;
    } catch {
      // An unproven identity must never remove a deny.
      retainedMachineRows.add(entry);
      return true;
    }
  });
  const literals = entries.filter((entry) => typeof entry !== "string")
    .filter(entry => retain(entry) || (retainedMachineRows.has(entry) && !expandedPaths.has(entry)) || keepTarget(entry, expandedPaths.get(entry) as string));
  const paths = entries.filter((entry): entry is T & string => typeof entry === "string");
  const homes = sensitiveDenyHomes();
  const aveHomes = [aveHome(), ...homes.map((home) => join(home, ".ave"))];
  const directories = new Set(
    [
      ...SENSITIVE_PATH_ENTRIES.filter((entry) => entry.kind === "dir" && entry.anchor !== "root").flatMap((entry) =>
        (entry.anchor === "ave-home" ? aveHomes : homes).map((home) => join(home, ...entry.segments)),
      ),
      ...electronUserDataDirs(userDataDir, homes).map((path) => path.replace(/[\\/]+$/, "")),
      ...aveHomeReadBoundaryRoots().map((path) => path.replace(/[\\/]+$/, "")), ...aveHomeReadBoundaryMasks(),
      ...writePersistenceDirectories(homes),
    ].map(path => caseFoldForMatch(path.replaceAll("\\", "/"))),
  );
  const profileFilteredPaths = kind === "read" || profile === undefined ? paths : paths.filter((original) => {
    if (retain(original)) return true;
    const path = expandedPaths.get(original) ?? original;
    try {
      // Use admission's canonical identity, including links and native aliases. Patterns and unresolved short names cannot prove disjointness.
      if (/[\0*?[\]%]|~\d+(?:\.|[\\/]|$)/.test(path.replace(/^\\\\\?\\/, ""))) return true;
      return !grantWithin(profile, path)
        || expandedGrants.some(grant => grantWithin(grant, path) || grantWithin(path, grant));
    } catch {
      // An unproven identity must never remove a deny.
      return true;
    }
  });
  return profileFilteredPaths
    .filter(path => retain(path) || (retainedMachineRows.has(path) && !expandedPaths.has(path)) || keepTarget(path, expandedPaths.get(path) as string))
    .map((path): T | string => (!/[\\/]$/.test(path) && directories.has(caseFoldForMatch(path.replaceAll("\\", "/"))) ? `${path}\\` : path))
    .concat(literals)
    // Last step: the runtime takes an admitted row verbatim and never looks it up again.
    .map((entry) => {
      const path = typeof entry === "string" ? entry : entry.path;
      const admission = admissions?.get(admissionKey(path));
      return admission === undefined ? entry : admittedWindowsEntry(path, admission) as unknown as T;
    });
}

function admissionKey(path: string): string {
  return path.replace(/[\\/]+$/u, "").replace(/^[A-Za-z]:/u, drive => drive.toLowerCase());
}

function keepWindowsDenyTarget(
  watches: SandboxWatchPublication[],
  entry: FilesystemPathEntry,
  expanded: string,
  expandedGrants: readonly string[],
  grantWithin: (root: string, path: string) => boolean,
  presentAtAdmission: boolean | undefined,
  required: boolean,
): boolean {
  const path = typeof entry === "string" ? entry : entry.path;
  if (isUncPath(expanded) || ((typeof entry === "string" || !entry.literal) && containsGlobCharsWin(expanded))) return true;
  const target = resolve(toForwardSlashes(expanded));
  let reachingGrants: readonly string[];
  try {
    reachingGrants = expandedGrants.filter(grant => grantWithin(grant, target) || grantWithin(target, grant));
  } catch (error) {
    rethrowLocalityFailure(error);
    // An unproven grant identity cannot justify leaving a target unprotected.
    reachingGrants = expandedGrants;
  }
  let present: boolean;
  try {
    // Only a walked local route is looked up; a walk that cannot finish keeps the row as a failed lookup does.
    present = presentAtAdmission ?? withLocalityDecision(() => localFs.lstat(admitLocalRoute(target).verdict) !== undefined);
  } catch (error) {
    rethrowLocalityFailure(error);
    // An incomplete walk reports the lookup that stopped it.
    const { code } = ((error as { cause?: NodeJS.ErrnoException }).cause ?? error) as NodeJS.ErrnoException;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      const key = windowsDenyTargetKey(target);
      if (!windowsDenyStatWarnings.has(key)) {
        windowsDenyStatWarnings.add(key);
        log.warn(`[sandbox-deny-target] Keeping ${path}: stat failed (${code ?? "unknown"})`);
      }
      return true;
    }
    present = false;
  }
  if (!present) {
    // Never hand an absent row to the native stamp: it would create it. A reachable row is watched instead.
    if (reachingGrants.length > 0) {
      // Required watches are checked and armed at the grant boundary.
      const publish = required ? undefined : prepareAbsentProtectedWatch(target, reachingGrants, false);
      if (publish !== undefined) watches.push({ path: target, roots: reachingGrants, publish });
      return false;
    }
    const key = windowsDenyTargetKey(target);
    if (!windowsAbsentDenyWarnings.has(key)) {
      windowsAbsentDenyWarnings.add(key);
      log.warn(`[sandbox-deny-target] Filtering ${path}: absent at stamp time`);
    }
  }
  return present;
}

// `readProjection` leaves out the Ave home file rows a boundary deny covers: all of them under a directory root, and those inside a
// denied top-level child of a profile-child home (`profileChildren`). Root files of a profile-child home keep their rows.
function getDefaultSensitiveDenyPaths(
  userDataDir: string | undefined,
  readablePrimarySessionRoot?: string,
  readProjection = false,
  profileChildren: ReadonlyMap<string, readonly string[]> = new Map(),
): string[] {
  const homes = sensitiveDenyHomes();
  const ave = aveHome();
  const aveHomes = [ave, ...homes.map((home) => join(home, ".ave"))];
  const directoryRoots = new Set(readProjection ? aveHomeReadBoundaryDirectoryRoots().map((root) => caseFoldForMatch(resolve(root))) : []);
  const coveredFileRow = (home: string, segments: readonly string[]): boolean => {
    const key = caseFoldForMatch(resolve(home));
    if (directoryRoots.has(key)) return true;
    const denied = profileChildren.get(key);
    if (denied === undefined || segments.length <= 1) return false;
    const child = segments[0];
    if (child === undefined) throw new Error("Ave home file row has no top-level segment");
    return denied.some((name) => caseFoldForMatch(name) === caseFoldForMatch(child));
  };
  // Electron userData dir — see electronUserDataDirs.
  const electronUserData = electronUserDataDirs(userDataDir, homes);
  const raw = [
    // The sensitive-path table, projected to literal absolute paths Projected from the single authority, SENSITIVE_PATH_ENTRIES in src/permissions/sensitive-paths.ts, which the in-process host-tool guard projects into globs. Do NOT hand-add a `join(home, …)` entry here — add a row to that table and BOTH surfaces deny it.
    ...SENSITIVE_PATH_ENTRIES.filter((entry) => !entry.closedByFolder && sensitiveEntryOnSandboxFloor(entry)).flatMap((entry) => {
      let paths: string[];
      switch (entry.anchor) {
        case "ave-home":
          paths = (readProjection && entry.kind === "file"
            ? aveHomes.filter((home) => !coveredFileRow(home, entry.segments)) : aveHomes)
            .map((home) => join(home, ...entry.segments));
          break;
        case "home":
          paths = homes.map((home) => join(home, ...entry.segments));
          break;
        case "root":
          // POSIX-rooted (`/etc/…`). Kept literal rather than `join`ed so the string stays a seatbelt/bwrap subpath on the platforms that have it. On win32 it would name a path on the current drive, so windowsDenyTargets drops it at the sandbox runtime boundary.
          paths = [`/${entry.segments.join("/")}`];
          break;
        default: {
          // Fail closed: an unrecognised anchor must not silently push `undefined` into the deny list the sandbox runtime is configured from.
          const exhaustive: never = entry.anchor;
          throw new Error(
            `sensitive-path entry has an unknown anchor: ${String(exhaustive)}`,
          );
        }
      }
      // A missing directory leaf needs its separator to avoid a file placeholder.
      return paths.filter((path) => {
        if (readablePrimarySessionRoot === undefined || entry.anchor !== "ave-home" || entry.access !== "read-only") return true;
        return caseFoldForMatch(canonicalizePathForMatch(path)) !== caseFoldForMatch(readablePrimarySessionRoot);
      }).map((path) => process.platform === "win32" && entry.kind === "dir" && entry.anchor !== "root"
        // A POSIX-rooted row never reaches the Windows lists (windowsDenyTargets drops it by its exact spelling), so it keeps that spelling.
        ? path + sep : path);
    }),
    // Operator-selected external keys can live inside a granted workspace. Keep the same frozen literal targets as the in-process host guard.
    ...getRuntimeSensitiveKeyPaths(),
    // Electron userData dir (whole dir — deny-by-default for future artefacts) Contains plugin OAuth session cookies/tokens, Cookies (SQLite), Local/Session Storage, Network Persistent State, Trust Tokens, ave-secrets.json. Not a table row: the EXACT dir is only knowable at runtime from `app.getPath("userData")`. The host guard pins the per-platform DEFAULT locations as static globs in SENSITIVE_PATH_PATTERNS instead.
    ...electronUserData,
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of raw) {
    // Lexical key: a link alias is a separate spelling the sandbox must deny.
    const key = caseFoldForMatch(resolve(p));
    if (!seen.has(key)) {
      seen.add(key);
      out.push(p);
    }
  }
  return out;
}

const WINDOWS_PROFILE_WRITE_FLOOR_ERROR = "Windows profile write floor could not establish all profile paths";

function windowsProfileWriteDenies(homes: readonly string[], resolveDocumentsPath: (() => string) | undefined) {
  return withLocalityDecision(() => {
    const roots = homes.map(home => win32.join(home, "Documents"));
    let bounded = true;
    if (resolveDocumentsPath !== undefined) {
      try {
        const path = stripExtendedPathPrefix(resolveDocumentsPath());
        if (/^[a-z]:[\\/]/i.test(path) && !/[\0\r\n*?:]/.test(path.slice(2))) roots.push(win32.normalize(path));
        // Direct UNC paths cannot be reached by local filesystem grants.
        else if (!isUncPath(path)) bounded = false;
      } catch {
        bounded = false;
      }
    }
    const paths = roots.flatMap(root => ["WindowsPowerShell", "PowerShell"].flatMap(engine =>
      ["profile.ps1", "Microsoft.PowerShell_profile.ps1"].flatMap(name => {
        const path = win32.join(root, engine, name);
        // A share spelling is no local identity to deny, and a local grant cannot reach it.
        if (isUncPath(path)) return [];
        try {
          const physical = HOST_PLATFORM === "win32" ? projectLocalWindowsFilesystemPath(path, MAX_WALK_UP) : resolvePathForPolicy(path);
          return [path, stripExtendedPathPrefix(physical)];
        } catch {
          // An unproven spelling never becomes a deny row; an unbounded floor leaves the config no write authority instead.
          bounded = false;
          return [];
        }
      })));
    return { paths, bounded };
  });
}

// The write floor overrides write grants and includes sensitive stores, saved conversations and persistence/re-exec paths, including config, shell startup and scheduler files; reading secrets alone does not prevent sandbox escape through later execution.
// Use literal host-derived paths without allow-if-missing behavior. Project the sensitive table directly, excluding private temp/HOME roots that each process must write; unlike read policy, config-wide write denial is deliberate.
export function getDefaultSensitiveWriteDenyPaths(
  userDataDir = _baseTrustedSettings?.userDataDir,
  resolveDocumentsPath?: () => string,
): string[] {
  return spelledPathEntries(getDefaultSensitiveWriteDenyEntries(userDataDir, resolveDocumentsPath), "denyWrite");
}

export function getDefaultSensitiveWriteDenyEntries(
  userDataDir = _baseTrustedSettings?.userDataDir,
  resolveDocumentsPath = scopedWindowsDocumentsPath() ?? _baseTrustedSettings?.resolveWindowsDocumentsPath,
): readonly FilesystemPathEntry[] {
  const floor = buildSensitiveWriteFloor(userDataDir, resolveDocumentsPath);
  if (!floor.bounded) throw new Error(WINDOWS_PROFILE_WRITE_FLOOR_ERROR);
  return Object.freeze(floor.entries);
}

function buildSensitiveWriteFloor(userDataDir: string | undefined, resolveDocumentsPath: (() => string) | undefined) {
  const homes = sensitiveDenyHomes();
  const readDeny = getDefaultSensitiveDenyPaths(userDataDir);
  const profiles = process.platform === "win32" ? windowsProfileWriteDenies(homes, resolveDocumentsPath) : undefined;
  // Non-device default grants are removed at the runtime source, so no compensating cache denies are needed.
  const homeWritePersistence = homes.flatMap((home) => [
    // POSIX shell startup files — a write here re-executes on the next shell
    join(home, ".zshenv"),
    join(home, ".zprofile"),
    join(home, ".zshrc"),
    join(home, ".zlogin"),
    join(home, ".zlogout"),
    join(home, ".bash_profile"),
    join(home, ".bash_login"),
    join(home, ".bashrc"),
    join(home, ".bash_logout"),
    join(home, ".profile"),
    // XDG config root — autostart entries, systemd --user units, app config
    join(home, ".config") + (process.platform === "win32" ? sep : ""),
    // macOS per-user Launch Agents — launchd runs the plist at login
    join(home, "Library", "LaunchAgents") + (process.platform === "win32" ? sep : ""),
  ]);
  const legacyHelperDirectory = legacyHelperWriteDenyPath();
  const writePersistence = [
    ...hostScriptWriteDenyPaths(),
    ...(profiles === undefined ? [] : profiles.paths),
    ...homeWritePersistence,
    // Deny cron persistence paths because later scheduler execution escapes the sandbox.
    ...POSIX_CRON_DENIES,
    // Preserve the vendor directory floor even after legacy helper starts are retired.
    legacyHelperDirectory,
  ];
  const seen = new Set<string>();
  const literalPaths = new Set(profiles?.paths);
  if (process.platform !== "win32" && /[*?[\]{}]/u.test(legacyHelperDirectory)) literalPaths.add(legacyHelperDirectory);
  const out: FilesystemPathEntry[] = [];
  for (const p of [...readDeny, ...writePersistence]) {
    // Lexical key: a link alias is a separate spelling the sandbox must deny.
    const key = caseFoldForMatch(resolve(p));
    if (!seen.has(key)) {
      seen.add(key);
      out.push(literalPaths.has(p) ? Object.freeze({ path: p, literal: true }) : p);
    }
  }
  return { entries: out, bounded: profiles?.bounded ?? true };
}

interface SandboxWatchPublication {
  readonly path: string;
  readonly roots: readonly string[];
  readonly publish: () => void;
}

// Build a fully-resolved SandboxRuntimeConfig from TRUSTED settings. Deny-by-default: when no `allowedDomains` are supplied the network section has an empty allow-list, which the sandbox runtime treats as "no egress". Weakening flags default to `false`/absent and are only set when explicitly present in the trusted `weakening` object. @internal Exported for unit tests only (the Windows-logic tests assert the win32 `windows.proxyPortRange` emission with `process.platform` forced). Not part of the module's runtime API — boot uses initializeOsSandbox.
export function buildSandboxConfig(
  trustedSettings: TrustedSandboxSettings,
): SandboxRuntimeConfig {
  return inAveHomeBoundarySnapshot(undefined, () => withLocalityDecision(() => sandboxPolicy(trustedSettings).commit()));
}

function sandboxPolicy(trustedSettings: TrustedSandboxSettings) {
  const watches: SandboxWatchPublication[] = [];
  return withLocalityDecision(() => {
    assertWindowsPolicyBudget(trustedSettings, true);
    trustedSettings = admitFilesystemPolicy(trustedSettings);
    const network = withTailnetPortDenies({
      // Deny-by-default — empty allow-list ⇒ no network egress.
      allowedDomains: [...(trustedSettings.allowedDomains ?? [])],
      deniedDomains: [...(trustedSettings.deniedDomains ?? [])],
      ...(trustedSettings.strictAllowlist !== undefined
        ? { strictAllowlist: trustedSettings.strictAllowlist }
        : {}),
      // TRUSTED-ONLY weakening: only ever from trusted host/user settings.
      ...(trustedSettings.weakening?.allowAllUnixSockets !== undefined
        ? { allowAllUnixSockets: trustedSettings.weakening.allowAllUnixSockets }
        : {}),
      // macOS worker-UDS control-channel allow (the seatbelt `(subpath <dir>)` rule). Host-allocated worker control-socket dirs only. Emitted whenever present; the sandbox runtime ignores it off macOS. See the WORKER UDS header.
      ...(trustedSettings.allowUnixSocketDirs !== undefined &&
      trustedSettings.allowUnixSocketDirs.length > 0
        ? { allowUnixSockets: [...trustedSettings.allowUnixSocketDirs] }
        : {}),
      // Use explicit empty http/https proxy strings to block ambient proxy inheritance; {} still falls through to host env. Only trusted URLs opt into chaining; noProxy merely bypasses and has no inheritance hazard.
      parentProxy: {
        http: trustedSettings.upstreamProxy?.http ?? "",
        https: trustedSettings.upstreamProxy?.https ?? "",
        ...(trustedSettings.upstreamProxy?.noProxy !== undefined
          ? { noProxy: trustedSettings.upstreamProxy.noProxy }
          : {}),
        ...(trustedSettings.upstreamProxy?.resolvesNames === true ? { resolvesNames: true } : {}),
      },
    }, trustedSettings.deniedDomains ?? []);

    // denyRead floor: ALWAYS union the centralized host-secret / sensitive read deny-list (getDefaultSensitiveReadDenyPaths) onto any caller-supplied denyRead. This is the SHARED config's read deny — the floor the sandbox runtime applies when a per-command wrap supplies NO `customConfig.filesystem.denyRead` of its own (the sandbox runtime's wrapWithSandbox does `customConfig?.filesystem?.denyRead ?? config.filesystem.denyRead` — a per-command denyRead REPLACES this, it does not union, so wraps that need this floor must restate it; see openWrapped in mcp-client.ts). Deduped, order-stable (sensitive floor first, then caller's).
    const sensitiveDenyRead = sensitiveReadFloorRows(trustedSettings.userDataDir);
    const denyReadUnion: PolicyFloorRow[] = [];
    const denyReadSeen = new Set<string>();
    // With external confinement, trusted read patterns stay in the settings for MXC launch admission.
    const aclDenyRead = process.platform === "win32" && trustedSettings.windows?.externalConfinement === true
      ? trustedSettings.denyRead?.filter(path => !isMxcReadPattern(path))
      : trustedSettings.denyRead;
    for (const row of [...sensitiveDenyRead, ...(aclDenyRead ?? []).map((path) => policyFloorRow(path, "denied", "secrets", false))]) {
      if (!denyReadSeen.has(row.path)) {
        denyReadSeen.add(row.path);
        denyReadUnion.push(row);
      }
    }
    // denyWrite floor: same boot-level belt as denyRead for callers that do not supply per-command filesystem.denyWrite. Per-command wraps still restate this SOT because the sandbox runtime's customConfig filesystem section replaces the shared arrays, but the session config now has a real persistence-vector floor too.
    const writeFloor = buildSensitiveWriteFloor(trustedSettings.userDataDir, trustedSettings.resolveWindowsDocumentsPath);
    const sensitiveWritePaths = spelledPathEntries(writeFloor.entries, "denyWrite");
    const windowsAdmission = admittedWindowsPolicies.get(trustedSettings);
    const requestedWrite = windowsAdmission?.pinned.allowWrite ?? trustedSettings.allowWrite ?? [];
    const mandatory = buildMandatorySandboxWritePolicy(
      writeFloor.bounded ? requestedWrite : [],
      trustedSettings.userDataDir,
      sensitiveWritePaths,
      sensitiveWritePaths.filter(path => isAbsolute(path) && !/[*?[\]]/.test(path)),
    );
    const requiredWriteDenies = [...new Set(mandatory.windowsRequiredWriteDenies)];
    const requiredWriteKeys = requiredWriteDenies.length > 0 ? new Set(requiredWriteDenies.map(windowsDenyTargetKey)) : undefined;
    const denyWriteUnion: FilesystemPathEntry[] = [];
    const denyWriteSeen = new Set<string>();
    for (const p of [...writeFloor.entries, ...mandatory.denyWrite, ...mandatory.closedGitContainers.map(({ path }) => path), ...(trustedSettings.denyWrite ?? [])]) {
      const key = filesystemDenyEntryKey(p);
      if (!denyWriteSeen.has(key)) {
        denyWriteSeen.add(key);
        denyWriteUnion.push(p);
      }
    }
    const sharedFloor = getProtectedReadDenyPaths(trustedSettings.userDataDir, trustedSettings.denyRead);
    const allowWrite = writeRootsOutsideReadDenies(mandatory.allowWrite, sharedFloor);
    const allowRead =
      trustedSettings.allowRead !== undefined ? readGrantsOutsideReadDenies(trustedSettings.allowRead, sharedFloor, []) : undefined;
    assertWindowsMachineRootWriteGrants(allowWrite);
    // Deny coverage retains requested envelopes and admitted roots, with write coverage separate from read coverage.
    const windowsWriteGrants: FilesystemPathEntry[] = [...allowWrite, ...(trustedSettings.allowWrite ?? []),
      ...(windowsAdmission?.requested.allowWrite.map(grant => grant.entry) ?? [])];
    const windowsGrants: FilesystemPathEntry[] = [...windowsWriteGrants, ...(windowsAdmission?.requested.allowRead.map(grant => grant.entry) ?? []),
      ...(trustedSettings.allowRead ?? []), ...(allowRead ?? [])];
    // The session's policy as rows; the package config below is one projection of them.
    const lists = toSandboxFilesystemLists(buildPolicyModel({
      floors: [...denyReadUnion, ...denyWriteUnion.map(pathEntryWriteFloorRow)],
      userGrants: [
        ...allowWrite.map((path) => policyGrantRow(path, "rw", "user-grant", false)),
        ...(allowRead ?? []).map((path) => policyGrantRow(path, "ro", "user-grant", false)),
      ],
      extensionManifests: [],
      launchGrants: [],
    }));
    const readDenies = sandboxReadDenyPaths(lists.denyRead, [...appOwnedSandboxReallowableRoots(), ...aveHomeReadBoundaryRoots()]);
    function requests() {
      const posix = posixOnlyDenyPaths();
      const local = (entry: FilesystemPathEntry) => typeof entry !== "string" || !posix.has(entry);
      return [
        sandboxDenyRequest(readDenies.filter(local), windowsGrants, windowsWriteGrants, "read", { user: aclDenyRead }),
        sandboxDenyRequest(lists.denyWrite.filter(local), windowsGrants, windowsWriteGrants, "write", { user: trustedSettings.denyWrite }),
      ];
    }
    function commit() {
      const filesystem: FilesystemConfig = {
        denyRead: windowsDenyTargets(
          watches,
          readDenies,
          trustedSettings.userDataDir,
          windowsGrants,
          windowsWriteGrants,
          "read",
          { user: aclDenyRead },
          requiredWriteKeys,
        ),
        allowWrite: lists.allowWrite,
        denyWrite: windowsDenyTargets(watches, lists.denyWrite, trustedSettings.userDataDir, windowsGrants, windowsWriteGrants, "write",
          { user: trustedSettings.denyWrite }, requiredWriteKeys),
        // An absent read list keeps the package's own default; an empty one grants nothing.
        ...(allowRead !== undefined ? { allowRead: lists.allowRead } : {}),
      };

      // Windows-only: pin the egress proxy bind range so it matches the WFP permit (the install flow permits the SAME range — see DEFAULT_WINDOWS_PROXY_PORT_RANGE). Always emitted on win32 (default range when not supplied) so the runtime config and the WFP rule never desync. Inert on mac/linux — the sandbox runtime ignores the `windows` section off Windows, but we only emit it on win32 to keep the config minimal and the non-Windows config shape unchanged. Part 6 of the carried sandbox-runtime patch reads `externalConfinement`; the package's own WindowsConfig type does not declare it.
      const windows: (WindowsConfig & { externalConfinement?: "embedder" }) | undefined =
        process.platform === "win32"
          ? {
              ...(windowsObligationsApply() ? { admittedEntriesOnly: true } : {}),
              ...(trustedSettings.windows?.externalConfinement === true
                ? { externalConfinement: "embedder" as const }
                : {}),
              proxyPortRange: [
                ...(trustedSettings.windows?.proxyPortRange ??
                  DEFAULT_WINDOWS_PROXY_PORT_RANGE),
              ] as [number, number],
            }
          : undefined;
      const config: SandboxRuntimeConfig = {
        network,
        filesystem: finishFilesystemPolicy(filesystem, trustedSettings, trustedSettings.denyWrite ?? [], hasConfiguredDenies(trustedSettings)) as FilesystemConfig,
        ...(windows !== undefined ? { windows } : {}),
        // TRUSTED-ONLY weakening flags (see TrustedSandboxSettings trust-boundary note). Only set when explicitly supplied by trusted settings.
        ...(trustedSettings.weakening?.allowAppleEvents !== undefined
          ? { allowAppleEvents: trustedSettings.weakening.allowAppleEvents }
          : {}),
        ...(trustedSettings.weakening?.enableWeakerNetworkIsolation !== undefined
          ? {
              enableWeakerNetworkIsolation:
                trustedSettings.weakening.enableWeakerNetworkIsolation,
            }
          : {}),
      };
      for (const watch of watches) watch.publish();
      return config;
    }
    return { requests, commit };
  });
}

// Only the native inventory crosses the await. Recompose with live routes and
// settings, and publish watches in the final decision without yielding.
async function prepareSandboxConfig(settings: TrustedSandboxSettings, signal?: AbortSignal) {
  const profile = await prepareProfileChildren(signal);
  const requests = inAveHomeBoundarySnapshot(undefined, () => profile(() => sandboxPolicy(settings).requests()));
  const denies = await prepareSandboxDenies(requests, signal);
  return () => inAveHomeBoundarySnapshot(undefined, () => profile(() => denies(() => buildSandboxConfig(settings))));
}

async function discardFailedSandboxInitialization(): Promise<void> {
  active = false;
  await stopEgressRelayService().catch((error: unknown) => {
    log.error("discarding a failed initialization: egress relay stop failed: %s", errorMessage(error));
  });
  _baseTrustedSettings = undefined;
  sandboxSession = undefined;
  resetWatchedRows();
}

// Initialize once from trusted settings and publish activity only after native execution succeeds. Empty global allow lists plus non-strict mode route each connection to the ask callback; on macOS/Linux accept only listener-vouched identities and literal true allows. Log monitoring defaults off.
function windowsDenyTargetPresent(path: string, admitted = false): boolean {
  let entry: ReturnType<typeof admitLocalPath>;
  try {
    entry = admitLocalPath(path);
    admitLocalRoute(dirname(path));
  } catch (error) {
    rethrowLocalityFailure(error);
    if (admitted) throw error;
    return true;
  }
  try {
    return localFs.lstat(entry) !== undefined;
  } catch (error) {
    rethrowLocalityFailure(error);
    const code = (error as NodeJS.ErrnoException).code;
    // An unreadable target is not proven absent; it keeps its stamp.
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

// An admitted present row is checked again too: it may have been removed since admission.
function denyStampSpellings(entries: readonly FilesystemPathEntry[]): string[] {
  return entries.map(entry => typeof entry === "string" ? entry : entry.path);
}

// The only gate between Ave and the native stamp: an absent literal row there would be created as a placeholder. Never reached by a shipping caller; a hit is a policy bug or a race and fails closed.
function assertWindowsDenyTargetsPresent(paths: readonly string[], admitted = false): void {
  if (process.platform !== "win32") return;
  withLocalityDecision(() => {
    for (const path of paths) {
      const spelling = stripExtendedPathPrefix(path);
      if (isUncPath(spelling) || containsGlobCharsWin(spelling) || !isAbsolute(spelling)) continue;
      if (!windowsDenyTargetPresent(spelling, admitted)) throw new Error(`Windows deny target is absent and would be created: ${spelling}`);
    }
  });
}

function checkWindowsSandboxStampTargets(filesystem: Partial<FilesystemConfig> | undefined): void {
  if (process.platform !== "win32") return;
  assertWindowsDenyTargetsPresent(denyStampSpellings([...(filesystem?.denyRead ?? []), ...(filesystem?.denyWrite ?? [])]));
  if (!AVE_HOME_ISOLATION_GUARD_ACTIVE) return;
  // Check the deny path's runtime expansion without subjecting protective rows to grant admission.
  const targets = [...expandWindowsFsPaths([
    ...(filesystem?.denyRead ?? []),
    ...(filesystem?.allowWrite ?? []), ...(filesystem?.allowRead ?? []),
  ], { mode: "deny" }), ...expandWindowsAclDenyLists([], filesystem?.denyWrite).denyWrite].filter(path => !isUncPath(path));
  checkSandboxStampTargets(targets);
}

export type WindowsIsolationResult =
  | { readonly status: "ready" }
  | { readonly status: "failed"; readonly error: unknown }
  | { readonly status: "cancelled" };

export interface OsSandboxInitialization {
  readonly isCurrent: () => boolean;
}

export async function initializeOsSandbox(
  { queryWindowsDocumentsPath, ...settings }: TrustedSandboxSettings & {
    readonly queryWindowsDocumentsPath?: WindowsDocumentsQuery;
  },
  askCb?: SandboxAskCallback,
  _enableLogMonitor = false,
  startupSignal?: AbortSignal,
): Promise<OsSandboxInitialization> {
  startupSignal?.throwIfAborted();
  if (sandboxResetPending !== undefined) {
    throw new Error("initializeOsSandbox: sandbox reset is pending");
  }
  if (active || sandboxInitializationPending) {
    throw new Error("initializeOsSandbox: already active or initializing — refusing to re-initialize");
  }
  sandboxInitializationPending = true;
  // Cancellation must not release the startup barrier before its current resource owner settles.
  try {
    if (process.platform === "darwin" || process.platform === "linux") {
      // Per-launch policies own filesystem and egress enforcement. The relay starts with no shared egress grants.
      assertAveHomePrivacyForConfinement();
      admitFilesystemPolicy(settings);
      // biome-ignore lint/correctness/useHookAtTopLevel: Establishes the host temp directory policy.
      useAppOwnedSandboxTempRoot();
      startupSignal?.throwIfAborted();
      const session = createSandboxSession();
      if (askCb !== undefined) {
        startEgressRelayService({ ask: askCb, ...(settings.upstreamRouter ? { router: settings.upstreamRouter } : {}) });
      }
      _baseTrustedSettings = settings;
      sandboxSession = session;
      active = true;
      return { isCurrent: () => active && sandboxSession === session };
    }
    if (process.platform !== "win32") throw new Error("The OS sandbox is unavailable on this platform");
    const trustedSettings = queryWindowsDocumentsPath !== undefined
      ? { ...settings, resolveWindowsDocumentsPath: await resolveWindowsDocumentsPath(queryWindowsDocumentsPath, startupSignal) }
      : settings;
    return await initializeSandboxRuntime(trustedSettings, askCb, startupSignal, queryWindowsDocumentsPath);
  } finally {
    sandboxInitializationPending = false;
  }
}

async function initializeSandboxRuntime(
  trustedSettings: TrustedSandboxSettings,
  askCb: SandboxAskCallback | undefined,
  startupSignal: AbortSignal | undefined,
  queryWindowsDocumentsPath: WindowsDocumentsQuery | undefined,
): Promise<OsSandboxInitialization> {
  assertWindowsPolicyBudget(trustedSettings, true);
  const configuredDenies = hasConfiguredDenies(trustedSettings);
  if (trustedSettings.windows?.externalConfinement !== true) assertAveHomePrivacyForConfinement();
  startupSignal?.throwIfAborted();
  _baseTrustedSettings = trustedSettings;
  sandboxSession = createSandboxSession(queryWindowsDocumentsPath);
  const session = sandboxSession;
  windowsAbsentDenyWarnings.clear();
  windowsDenyStatWarnings.clear();
  try {
    // biome-ignore lint/correctness/useHookAtTopLevel: Establishes the host temp directory policy.
    useAppOwnedSandboxTempRoot();
    startupSignal?.throwIfAborted();
    const compose = getWindowsPathFactsWorkerEntry() && windowsObligationsApply()
      ? await prepareSandboxConfig(trustedSettings, startupSignal) : () => buildSandboxConfig(trustedSettings);
    startupSignal?.throwIfAborted();
    const config = compose();
    assertNoLocalBinding(config);
    noteSandboxUnixSocketPolicy(config.network.allowAllUnixSockets === true);
    // Every contained Windows route gets its egress from the relay. Its allow list stays empty: each destination goes to the ask callback,
    // and without one the service is not started, so no route opens.
    if ((isContainerShellRouteEnabled(process.platform) || isContainerHolderRouteEnabled(process.platform)) && askCb !== undefined) {
      startEgressRelayService({ ask: askCb, ...(trustedSettings.upstreamRouter ? { router: trustedSettings.upstreamRouter } : {}) });
    }
    checkWindowsSandboxStampTargets(config.filesystem);
    active = true;
    return { isCurrent: () => active && sandboxSession === session };
  } catch (error) {
    await discardFailedSandboxInitialization();
    throw windowsAclBudgetError(error, configuredDenies);
  }
}


// The host-owned root used for the runtime's inline TMPDIR assignment. Non-device write roots come only from caller policy; setting TMPDIR alone grants no access. Confined principals receive their own directory below this root, with the root read-denied and only their own directory granted.
export function appOwnedSandboxTempRoot(): string {
  return join(sandboxPrivateBase(), "tmp");
}

// The directory the sandbox private roots live in: `<AVE_HOME>/sandbox`. Under the test runner with no `AVE_HOME` of its own, it is the per-run directory `vitest.globalSetup.ts` makes instead. These roots hold every confined process's HOME and temp directory, and the boot sweep empties them, so a test resolving them to the developer's real `~/.ave` would put its directories where a running app's boot deletes them — and a test that swept would delete the running app's. A test process without that directory is refused rather than defaulted to the real one. The app's seam answers nothing (`ave-home-test-guard.ts`); only the test runner's guard does.
function sandboxPrivateBase(): string {
  return testSandboxPrivateBase() ?? join(aveHome(), "sandbox");
}

// Where every confined process's throwaway sandbox HOME is created on macOS and Linux (`sandbox-process-home.ts`), one `mkdtemp` directory each; Windows keeps them under the container runtime root (`mxcSandboxHomesParent`). App-owned, beside the temp root, rather than under the host's temp directory: there, nothing denied reading it, so any confined process could list the host temp directory and read another one's HOME. Under this root the read floor denies it (getDefaultSensitiveReadDenyPaths) and each wrap re-allows its own HOME alone.
export function appOwnedSandboxHomeRoot(): string {
  return join(sandboxPrivateBase(), "home");
}

// Where the workspace terminal hands its sandboxed shell command to the trampoline it spawned on the pty (`terminal-tty-handoff.ts`): one `mkdtemp` directory with one fifo per spawn. The host alone writes here. No wrap grants it, so no confined process can write the fifo (which the trampoline runs unsandboxed), and the read floor denies it, so none can read the command and environment out of it either.
export function appOwnedTerminalHandoffRoot(): string {
  return join(sandboxPrivateBase(), "handoff");
}

// The private roots a wrap re-opens its own directory inside: each confined process's HOME and temp live under them, and the terminal's handoff. Their macOS denies are spelled exactly (sandboxReadDenyPaths) so the re-allow survives.
function appOwnedSandboxReallowableRoots(): string[] {
  if (process.platform === "win32") return [];
  return [appOwnedSandboxTempRoot(), appOwnedSandboxHomeRoot(), appOwnedTerminalHandoffRoot()];
}

// The roots of the confined processes' private directories, read-denied by the floor. The container runtime root is one of them on every platform, and the only one on Windows, where it is spelled as that platform's directory rows are, with a trailing separator: it holds what used to be staged under the Ave home, outside it, and stays as unreadable to every other confined process as it was there. On Windows it also holds every sandbox HOME (`homes`), and a confined process is re-opened its own HOME alone. Naming it never throws, whatever state the account's cache directory is in.
export function appOwnedSandboxPrivateRoots(): string[] {
  if (process.platform === "win32") return [mxcRuntimeRootFloorPath() + sep];
  return [...appOwnedSandboxReallowableRoots(), mxcRuntimeRootFloorPath(), ...(process.platform === "linux" ? linuxPrivateSocketRoots() : [])];
}

// Create a sandbox private root `0o700` if it is absent, and refuse one that is not a real directory. Its ancestors may be links (`AVE_HOME` may be one); the root itself is the host's, and every directory a wrap grants is made inside it, so a link here would put them somewhere the read floor does not name.
export function ensureSandboxPrivateRoot(root: string): string {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const entry = lstatSync(root);
  if (!entry.isDirectory()) {
    throw new Error(`sandbox: ${root} is not a directory the host created; refusing to create sandbox directories in it`);
  }
  return root;
}

let appOwnedTempRootReady = false;

// Whose temp directory a confined process gets: a plugin, covering its child, its workers and its bundled hooks, one MCP stdio server, or a user command hook.
export interface SandboxTempPrincipal {
  readonly kind: "plugin" | "mcp" | "hook";
  readonly id: string;
}

const SANDBOX_TEMP_PRINCIPAL_KINDS: ReadonlySet<string> = new Set(["plugin", "mcp", "hook"]);

// The longest id, in UTF-8 bytes, that names a temp directory. Its hex form after the longest kind prefix stays under the 255-byte name limit every supported filesystem has.
const MAX_SANDBOX_TEMP_PRINCIPAL_ID_BYTES = 120;

// The directory name a principal's temp directory has under the shared root: `<kind>-<hex of the id's UTF-8 bytes>`. Lowercase hex is one spelling per id on case-insensitive and case-sensitive filesystems alike, carries no separator, dot or link-like segment whatever the id holds (an agent plugin's id contains `/`), and the kind prefix keeps a plugin and an MCP server with the same id apart. An id that is empty, longer than MAX_SANDBOX_TEMP_PRINCIPAL_ID_BYTES, or not well-formed text (whose UTF-8 bytes would be shared with another id's) is refused.
export function sandboxTempPrincipalDirName(principal: SandboxTempPrincipal): string {
  if (!SANDBOX_TEMP_PRINCIPAL_KINDS.has(principal.kind)) {
    throw new Error(`sandbox temp: unknown principal kind ${JSON.stringify(principal.kind)}`);
  }
  const bytes = Buffer.from(principal.id, "utf8");
  if (bytes.length === 0 || bytes.length > MAX_SANDBOX_TEMP_PRINCIPAL_ID_BYTES || bytes.toString("utf8") !== principal.id) {
    throw new Error(
      `sandbox temp: ${principal.kind} id ${JSON.stringify(principal.id)} cannot name a temp directory `
        + `(empty, longer than ${MAX_SANDBOX_TEMP_PRINCIPAL_ID_BYTES} UTF-8 bytes, or not well-formed text)`,
    );
  }
  return `${principal.kind}-${bytes.toString("hex")}`;
}

const createdSandboxTempPrincipalDirs = new Set<string>();

// The principal temp directories this process has handed to a wrap. The boot sweep keeps them: a directory a process started during this boot is using is never removed, whatever order boot and the first wrap run in.
export function sandboxTempPrincipalDirsInUse(): ReadonlySet<string> {
  return createdSandboxTempPrincipalDirs;
}

// Grant only the real principal temp directory and deny its shared root; same-user mode bits alone cannot protect neighbours. Refuse links and sweep legacy planted entries before any wrap.
export function ensureSandboxTempPrincipalDir(principal: SandboxTempPrincipal): { readonly dir: string; readonly root: string } {
  const root = ensureSandboxPrivateRoot(appOwnedSandboxTempRoot());
  const dir = join(root, sandboxTempPrincipalDirName(principal));
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const entry = lstatSync(dir);
  if (!entry.isDirectory()) {
    throw new Error(`sandbox temp: ${dir} is not a directory the host created; refusing to grant it`);
  }
  // A principal may have narrowed its own directory's mode; the host decides it.
  if ((entry.mode & 0o7777) !== 0o700) chmodSync(dir, 0o700);
  createdSandboxTempPrincipalDirs.add(dir);
  return { dir, root };
}

// The sandbox wrapper supplies its own TMPDIR. Set the principal's temp variables inside the sandbox.
export function sandboxTempEnvLaunch(
  dir: string,
  command: string,
  args: readonly string[],
): { readonly command: string; readonly args: string[] } {
  // env(1) reads an executable containing '=' as an assignment. Pass that pathname as a positional argument.
  const launch = command.includes("=") ? ["/bin/bash", "-c", 'exec -- "$@"', "sandbox-temp", command, ...args] : [command, ...args];
  return {
    command: SANDBOX_TEMP_ENV_LAUNCHER,
    args: [`TMPDIR=${dir}`, `TMP=${dir}`, `TEMP=${dir}`, ...launch],
  };
}

// `env(1)`, never a `PATH` lookup: both platforms that wrap ship it here.
const SANDBOX_TEMP_ENV_LAUNCHER = "/usr/bin/env";

export function useAppOwnedSandboxTempRoot(): string {
  const root = appOwnedSandboxTempRoot();
  if (appOwnedTempRootReady) return root;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  // The current name and the one the sandbox runtime keeps for compatibility. Both, because reading which one a given sandbox-runtime version prefers is a fact that can change under us, and disagreeing with ourselves would put the child somewhere neither we nor the reader expects.
  process.env.CLAUDE_CODE_TMPDIR = root;
  process.env.CLAUDE_TMPDIR = root;
  appOwnedTempRootReady = true;
  return root;
}

export function normalizeEgressUnion(
  domains: readonly string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (entry: string): void => {
    if (!seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
    }
  };
  for (const raw of domains) {
    if (typeof raw !== "string") continue;
    const d = raw.trim().toLowerCase();
    if (d.length === 0 || d === "*") continue;
    if (d.startsWith("*.")) {
      // Already a wildcard — pass through (no apex implied by a bare `*.d`).
      add(d);
      continue;
    }
    // Bare domain: emit apex + every strict subdomain to mirror Ave's dot-boundary suffix match against the sandbox runtime's exact/`*.` two-branch matcher.
    add(d);
    add(`*.${d}`);
  }
  return out;
}

// The TRUSTED host-settings slice computeDynamicEndpointHosts reads. Intentionally a structural subset of `AppSettings` (not an import of it) so the function is pure, unit-testable in isolation, and tolerant of partial settings shapes (test doubles, pre-migration files). Only the LLM vendor blocks' user-configured `baseUrl`s are consulted — the dynamic endpoints a sandboxed worker actually reaches.
export interface DynamicEndpointSettings {
  readonly llm?: {
    readonly vendors?: Record<string, { readonly baseUrl?: string } | undefined>;
    // The active provider preset carries its own endpoint outside the generic custom-provider block; include it when composing worker domain policy.
    readonly marketplaceProviderPresetId?: string;
  };
  readonly marketplace?: {
    readonly installedProviderPresets?:
      | readonly { readonly providerId: string; readonly baseUrl?: string }[]
      | undefined;
  };
}

// Reduce trusted, host-configured endpoint URLs to distinct hostnames for worker policy composition. Malformed URLs contribute no grant. This helper supplies names only; the invocation proxy separately checks resolved network addresses before connecting. These endpoints do not bypass shell approval.
export function computeDynamicEndpointHosts(
  settings: DynamicEndpointSettings | undefined,
): string[] {
  const seen = new Set<string>();
  const hosts: string[] = [];
  const baseUrls = llmRouteBaseUrls({
    vendors: settings?.llm?.vendors,
    marketplaceProviderPresetId: settings?.llm?.marketplaceProviderPresetId,
    installedProviderPresets: settings?.marketplace?.installedProviderPresets,
  });
  for (const trimmed of baseUrls) {
    let hostname: string;
    try {
      // Strip trailing dot from FQDN-style URLs (e.g. `res.openai.azure.com.`) so they normalize to the bare hostname the sandbox matcher expects.
      hostname = new URL(trimmed).hostname.replace(/\.$/, "");
    } catch {
      // Malformed endpoint — NOT a wildcard, NOT an allow-all fallback. It simply contributes no host (deny-by-default per the no-fallback rule).
      continue;
    }
    const host = hostname.trim().toLowerCase();
    if (host.length === 0 || seen.has(host)) continue;
    seen.add(host);
    hosts.push(host);
  }
  return hosts;
}

// Only host-allocated socket directories may update shared policy; never accept plugin/manifest/server paths. Register before wrapping, refcount holders and preserve trusted base config. macOS needs a directory subpath; Linux needs AF_UNIX plus the writable bind, since per-command network overrides are inert.
// Whether `path` is at or inside `sandboxHome`, a HOME this process created and still holds, directly inside a private root's `homes`. A path alone proves nothing: the HOME must be a live allocation.
export function insideOwnWindowsSandboxHome(path: string, sandboxHome: string | undefined): boolean {
  if (sandboxHome === undefined || !liveSandboxProcessHomes.has(sandboxHome)) return false;
  const home = win32.resolve(sandboxHome).toLowerCase();
  if (!appOwnedSandboxPrivateRoots().some(root => win32.dirname(home) === win32.join(root, "homes").toLowerCase())) return false;
  return isWindowsPathAtOrUnder(win32.resolve(path), home);
}

// Per-command cleanup pass-through (`SandboxManager.cleanupAfterCommand`). Call after a wrapped command finishes.
// Stop the relay and clear session state.
export function resetOsSandbox(): Promise<void> {
  sandboxResetPending ??= resetSandboxRuntime().finally(() => {
    sandboxResetPending = undefined;
  });
  return sandboxResetPending;
}

async function resetSandboxRuntime(): Promise<void> {
  // The host owns the processes. Their invocation release, after termination, still owns bare-layout cleanup even if the runtime is reset first.
  active = false;
  clearPosixRelayCapability();
  for (const unsubscribe of violationSubscriptions) unsubscribe();
  // Reset base settings and live socket holders so reinitialization cannot inherit stale allowances.
  _baseTrustedSettings = undefined;
  sandboxSession = undefined;
  windowsAbsentDenyWarnings.clear();
  windowsDenyStatWarnings.clear();
  try {
    await stopEgressRelayService();
  } finally {
    // The runtime release ended every grant; what a writer left at a watched name is moved before the watches are dropped.
    await sweepWatchedRowsForNextResult({ commandId: "sandbox-reset" });
    resetWatchedRows();
    // Drop every wrapped-worker marker (MCP servers AND host-spawned plugin workers) so a torn-down sandbox cannot leave a stale `os-sandbox` signal the reviewer would honour. Lazy import keeps the module-load edge one-way (sandbox-capability is renderer-safe and never imports back into this main-only module).
    const { clearWrappedMcpServers, clearWrappedPluginWorkers, clearConfinedPluginChildren } =
      await import("./sandbox-capability.js");
    clearWrappedMcpServers();
    clearWrappedPluginWorkers();
    clearConfinedPluginChildren();
  }
}

// Shutdown releases the relay after confined children have exited.
export async function releaseSandboxForExit(): Promise<void> {
  // An initializing owner can already hold proxies or bridges without an active capability.
  if (active || sandboxInitializationPending || sandboxResetPending !== undefined || violationSubscriptions.size > 0) {
    await resetOsSandbox();
  }
}

/**
 * The note for a failed command whose git could not read an absent `.git` this launch denied at a write root: the container
 * refuses reads of a denied absent name, so git reports it as unreadable instead of walking on. Git's own output is kept as
 * it is. PowerShell reports a failed native command as 1, so git's 128 is not required.
 */
export function absentGitMarkerNote(output: string, exitCode: number | null | undefined, deniedMarkers: readonly string[],
  exists: (path: string) => boolean): string | undefined {
  if (exitCode === 0 || exitCode === null || exitCode === undefined) return undefined;
  const denied = new Set(deniedMarkers.filter(path => /[\\/]\.git$/iu.test(path)).map(path => win32.resolve(path).toLowerCase()));
  for (const match of output.matchAll(/^fatal: error reading '([^'\r\n]+)'\r?$/gmu)) {
    const [, reported = ""] = match;
    const marker = win32.resolve(reported);
    if (denied.has(marker.toLowerCase()) && !exists(marker)) return t("sandboxPolicy.absentGitMarker");
  }
  return undefined;
}

// Append invocation relay denials and host policy notices to command output.
export async function annotateWithSandboxViolations(
  commandId: string,
  text: string,
  command?: string,
  notices: readonly string[] = [],
  exitCode?: number | null,
): Promise<string> {
  const joined = [text, ...new Set(notices)].filter(Boolean).join("\n");
  const relayed = egressRelayViolationLines(commandId);
  const annotated = relayed.length === 0 ? joined : `${joined}${EOL}<sandbox_violations>${EOL}${relayed.join(EOL)}${EOL}</sandbox_violations>`;
  // A command that succeeded was not stopped by the metadata protection.
  if (exitCode === 0 || annotated.includes("`.git` metadata is protected; rerun outside the sandbox after approval")) return annotated;
  // Only the folder named `.git`: an address ends in `app.git`. The relay's own lines name a refused connection, never a file.
  const deniedMetadata = /(?<![\p{L}\p{N}_.-])\.git(?:[\\/\s:'"`’]|$)/imu.test(joined)
    && /(?:permission denied|operation not permitted|read.only file system|sandbox.*deny|sandbox.*violation|invalid gitfile format|not a directory)/iu.test(joined);
  // Protected metadata can make repository creation fail before a direct write error is reported. This only explains the existing host-approval route.
  const blockedCloneDestination = command !== undefined && /\bgit\b[^\n]*\bclone\b/u.test(command)
    && /destination path .*already exists and is not an empty directory/iu.test(annotated);
  if (deniedMetadata || blockedCloneDestination) {
    return `${annotated}\n\`.git\` metadata is protected; rerun outside the sandbox after approval\n`
      + (/\.git[\\/](?:modules|worktrees)\b/iu.test(annotated)
        ? "`.git/worktrees` and `.git/modules` are read-only: a sandboxed command cannot add, move or remove a linked worktree or submodule. With very many of them, some are read-only themselves.\n" : "")
      + 'Use the existing shell request with executionMode: "host" and a justification; host approval is required.';
  }
  return annotated;
}

// One violation as the sandbox runtime's store reports it.
export interface SandboxViolationRecord {
  readonly line: string;
  readonly encodedCommand?: string;
  readonly timestamp: Date;
}

// Replay the relay's retained tail on subscribe and on every change, preserving record identity.
export async function subscribeSandboxViolations(
  listener: (violations: readonly SandboxViolationRecord[]) => void,
): Promise<() => void> {
  const offRelay = subscribeEgressRelayViolations(listener);
  const unsubscribe = () => {
    if (violationSubscriptions.delete(unsubscribe)) offRelay();
  };
  violationSubscriptions.add(unsubscribe);
  return unsubscribe;
}
