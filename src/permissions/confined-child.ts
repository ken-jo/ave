import { closeExtensionFiles, rankExtensionFilesystem } from "./extension-closed-files.js";
import { assertExtensionFoldersOpen, extensionFileDenies, type StartFileDenies } from "./rules/scoped-rule-matcher.js";
import { LINUX_HOLDER_BRIDGE_PORT } from "./mxc-linux.js";
import type { WindowsExtensionInvocation } from "./windows-extension-launch.js";
import type { WindowsExtensionAttempt } from "./windows-extension-lifecycle.js";
// Per-command deny arrays replace the shared boot floor, even when empty; this primitive always restates it so children cannot regain secret reads. Callers provide allow paths only.
import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { resolveHostProgram } from "../shared/host-program-path.js";
import { raceWithTimeout } from "../shared/abortable-deadline.js";
import { containerHolderStopMs } from "../shared/tool-timeout-policy.js";
import { admitLocalRoute, localFs, withLocalityDecision } from "../shared/local-path-io.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, win32 as winPath } from "node:path";
import type { Readable, Writable } from "node:stream";

import { getDefaultSensitiveWriteDenyEntries, assertExtensionStartAllowed, admitMxcExtensionFilesystem, appOwnedSandboxHomeRoot, appOwnedSandboxTempRoot, appOwnedTerminalHandoffRoot, runWithSandboxWritePreflight, userDenyInsidePierceNotices } from "./os-sandbox.js";
import { createAveHomeBoundarySnapshot } from "./ave-home-boundary-snapshot.js";
import { admitWindowsLookupPaths } from "./admitted-obligation.js";
import { captureShellWorkingDirectoryIdentity, pinShellWorkingDirectory, sameShellWorkingDirectoryIdentity, type ShellWorkingDirectoryIdentity } from "./shell-working-directory-identity.js";
import { holdWindowsDirectory, type HeldWindowsDirectory } from "../shared/windows-path-facts.js";
import { createWindowsPinScope, getWindowsPathFactsWorkerEntry, withWindowsRuntimePathFacts } from "../shared/windows-boot-path-facts.js";
import { egressInvocationAbortSignal, egressInvocationOwner, openEgressInvocation, type WorkerEgressOwner } from "./egress-invocations.js";
import {
  getExtensionBackendPlan,
  getMacHolderCapability,
  getWindowsHolderBackendPlan,
  onSandboxStatusChanged,
} from "./sandbox-capability.js";
import { isMacExtensionPlan } from "../shared/sandbox-capability-info.js";
import { isContainerHolderRouteEnabled } from "../shared/container-platform.js";
import { openMxcEgressLease, openMxcEgressSocketLease } from "./egress-host-listener.js";
import type { LinuxHolderRows, LinuxHolderStaging } from "./holder-admission-linux.js";
import { provenLinuxHolderRoute } from "./linux-holder-route.js";
import { buildMxcConfinedChildRequest } from "./mxc-confined-child-request.js";
import { assertMxcBootstrapDigest, resolveMxcHolderBootstrap } from "./mxc-holder-bootstrap.js";
import { mxcHeldImageIdentity } from "./mxc-held-image-identity.js";
import type { MxcHeldImageEntry } from "./mxc-supervisor-image-hold.js";
import { getConfiguredHostResources } from "../main/host-resources.js";
import { isWindowsPathAtOrUnder, rankMxcFilesystem, strictlyUnder, type MxcFilesystemGrants, type MxcRankedPath } from "./mxc-windows.js";
import { PluginDirectoryReadGrantError, type DirectoryReadSupervisorIdentity, type PluginDirectoryReadGrant } from "./plugin-directory-read-grant-types.js";
import type { HeldPluginDirectoryReadRoot } from "./windows-plugin-directory-read-hold.js";
import { onPluginDirectoryReadGrantsChanged } from "./permission-settings-store.js";
import { admitWindowsDataDirectory, windowsDataDirectoryIdentity } from "./windows-data-directory.js";
import { assertMxcWatchedRowsCurrent, claimMxcWatchedRows, deferWatchedReceipt, WatchedQuarantineError } from "./windows-watched-rows.js";
import { assertMxcExtensionSupervisorPreflight, spawnMxcExtensionProcess, type OwnedMxcExtensionProcess } from "./mxc-extension-process.js";
import { assertMxcNoWritableDenyAncestorExposure, inspectMxcProtectedNameLimitation } from "./mxc-ranked-holder-filesystem.js";
import {
  MxcDescendantNestingError,
  MxcExternalImageLimitationError,
  MxcImagePathUnverifiedError,
  MxcExtensionReadinessRefusedError,
  MxcNativeEntryRequiredError,
  MxcProcessCleanupError,
  MxcProcessContractError, MxcSharedNameError,
  MxcWritableDenyAncestorError,
  ManagedPythonUnverifiedError,
  WorkerTransportUnsupportedError,
} from "./mxc-extension-errors.js";
import type { ContainedPathRuntime } from "../sandbox/contained-path-runtime.js";
import { admitMxcExtensionStart, assertMxcExtensionAdmission, createMxcExtensionAdmission, consumeMxcExtensionAdmission } from "./mxc-extension-admission.js";
import { onWindowsContainerEvidenceChanged } from "./windows-confinement-evidence.js";
import { measurePosixExecutableIdentity, posixHolderPaths, seatbeltHolderEnvironment, seatbeltHolderProcess, type MxcHolderProcess } from "./holder-admission-darwin.js";
import { captureSeatbeltHolderFloors, composeSeatbeltHolderLaunch, startSeatbeltHolder, type SeatbeltHolderFloors, type SeatbeltHolderLaunchInput } from "./seatbelt-holder-launch.js";
import { newHolderLabels } from "./holder-label-sweep.js";
import { provenSeatbeltHolderRoute } from "./seatbelt-holder-boot.js";
import type { ExtensionStartPresentation } from "./extension-start-consent.js";
import type { PluginWorkerControl } from "../plugins/public-contract.js";
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import { assertMxcHolderLifetimeAdmissionOpen, assertMxcHolderReplacementScopeAvailable, onMxcHolderLifetimeAdmissionSealed, registerMxcHolderLifetime } from "./mxc-holder-lifetime.js";
import { runLinuxCleanup } from "./mxc-linux-cleanup.js";
import { requireLinuxOnlineHolderLaunchReadiness } from "./mxc-linux-launch-readiness.js";
import { mxcRuntimeRootsArea } from "./mxc-runtime-root.js";
import { requireExtensionRuntimeRoot } from "./windows-extension-start-integrity.js";
import { assertIssuedContainerHomeInPlace, heldIssuedContainerHome, isIssuedContainerHome, issuedContainerHome } from "./sandbox-home-registry.js";
import { assertWriteGrantsOutsideConfinementState, declaredConfinementStatePaths } from "./confinement-state-paths.js";
import { assertMxcHolderPrivateDirectories, type MxcExtensionFilesystemOwnership } from "./mxc-filesystem-ownership.js";
import { assertManagedChildProcessAdmissionOpen, trackManagedChildProcess } from "../main/managed-child-processes.js";
import { createLogger } from "../lib/logger.js";
import { errorMessage } from "../shared/error-message.js";
import { mainDir } from "../main/main-paths.js";

const log = createLogger("confined-child");

// Where the confined child runtime's entry lives: the reference runtime a plugin child runs, and the stdio relay a Windows sandboxed process runs through. Resolved from `mainDir`, NOT from this module's own `import.meta.url`: the main process is an esbuild bundle with code splitting, so this file executes from `main.js` or from a hashed `chunks/*.js` and has no fixed relationship to any emitted sibling. `main-paths.ts` is the one place that answers "where are the runtime assets", and `plugin-child-main` is registered as its own esbuild entry point so an actual file exists there to run.
export function resolvePluginChildEntryPath(): string {
  return join(mainDir, "plugin-child-main.js");
}

export interface ConfinedChildSpec {
  readonly command: string;
  readonly args: readonly string[];
  // Used for the managed-child registration and in errors.
  readonly label: string;
  readonly egressOwner: WorkerEgressOwner;
  readonly requireWrap?: boolean;
  readonly requireProcessGroupReaper?: boolean;
  // Secret-stripped base environment the child starts from.
  readonly baseEnv: NodeJS.ProcessEnv;
  // Overlaid last — the sandbox process HOME, which must win.
  readonly extraEnv?: Record<string, string>;
  // Revalidate authority before preparation and immediately before spawning.
  readonly assertStillValid?: (phase?: "create", confinement?: SpawnConfinement) => void;
  // Refresh asynchronous authority after launch preparation; the synchronous fence below still runs immediately before spawn.
  readonly refreshStillValid?: () => Promise<void>;
  readonly onSpawn?: (child: ChildProcess) => void;
  // The child's standard streams. Defaults to `["ignore", "pipe", "pipe"]`, so a caller with no use for stdin does not hand an idle descriptor into a confined process. Both callers pipe stdin today, for different reasons: the JS plugin child is a JSON-RPC server whose pipes the host owns, and the plugin worker's stdin is the host's liveness pipe (see `worker-spawn.ts`) — it carries no bytes and closes only when the host process is gone.
  readonly stdio?: StdioOptions;
  readonly windowsAttempt?: WindowsExtensionAttempt;
  readonly cwd?: string;
  /** The per-start consent of an extension start nothing confines; this spawn spends it. */
  readonly extensionStart?: Omit<ExtensionStartPresentation, "spend">;
}

// The confinement reported for the specific child or holder.
export type SpawnConfinement = "macos-sandbox" | "linux-bubblewrap" | "windows-mxc" | "macos-seatbelt" | "linux-container" | "unconfined";

// A registered child and its standard streams.
export interface ConfinedChildSpawn {
  readonly child: ChildProcess;
  readonly confinement: SpawnConfinement;
  // A stream is null when the corresponding stdio entry is not a pipe.
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
}

/** Native holders use owned streams and completion, never a fabricated ChildProcess. */
export interface MxcConfinedChildSpec extends Pick<ConfinedChildSpec,
  "command" | "args" | "label" | "egressOwner" | "assertStillValid" | "baseEnv"> {
  readonly requiresMcpHolder?: true;
  readonly approvedDirectoryReads?: readonly PluginDirectoryReadGrant[];
  readonly assertDirectoryReadAuthorityCurrent?: () => void;
  readonly posixDependency?: import("./sealed-dependency-worker.js").PosixDependencyWorker;
  readonly dependency?: import("./sealed-dependency-worker.js").WindowsDependencyWorker;
  readonly managedPython?: import("./managed-python-worker.js").ManagedPythonBinding;
  /** `node` or `bun` from the host's PATH, for an approved local package. */
  readonly pathRuntime?: ContainedPathRuntime;
  readonly bunComponent?: { readonly root: string; readonly files: readonly string[] };
  readonly allowRead?: readonly string[];
  readonly allowWrite?: readonly string[];
  readonly floorPierces?: readonly string[];
  /** Host-owned variables the holder kind receives on its legacy path; see `MxcConfinedChildRequestInput.holderEnv`. */
  readonly holderEnv?: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly home: string;
  readonly temp: string;
  /** Captured by the host from the owning incarnation, independently of requested grants. */
  readonly filesystemOwnership: MxcExtensionFilesystemOwnership;
  /** The holder's host-minted staging root, the one write grant inside the container's own state. */
  readonly stagingRoot?: string;
  readonly dataOnlyDirectory?: string;
  readonly replacementScope?: string;
  readonly releaseStaging?: () => Promise<void>;
  /** Keep the native lifecycle pending while the owner is retrying a release. */
  readonly deferUnverifiedTermination?: () => boolean;
  /** Exposes this Windows worker lifetime before native creation can fail. */
  readonly onLifetimeRegistered?: (released: Promise<void>) => void;
  /** Observe workload streams and receipts while the Windows launch is still pending. */
  readonly onWindowsProcessOwned?: (process: Pick<OwnedMxcExtensionProcess, "stderr" | "workerStatus">) => void;
  readonly holder: object;
  readonly parent?: MxcConfinedChildSpawn;
  /** The adapter's own check of the exact request, on a snapshot, before the receipt is minted. A throw refuses the start. */
  readonly assertRequest?: (request: ContainerRequest, admittedCwd: string) => void;
  /** This caller can consider a trusted host start after a qualifying Windows MXC refusal. */
  readonly allowProtectedNameLimitation?: boolean;
  readonly allowExternalImageLimitation?: boolean;
  readonly ownerApprovedMcp?: true;
  readonly profileHome?: string;
  readonly approvedWrites?: readonly string[];
  /** Retain a synchronous re-proof for the host create gate while the adapter owns staging. */
  /** Windows-only lifecycle barrier after MXC admission and before process creation. */
  readonly beforeCreate?: () => Promise<void>;
  readonly windowsAttempt?: WindowsExtensionAttempt;
  readonly assertDefinitionCurrent?: (prepared: WindowsExtensionInvocation) => void;
  /** Host adapter's negotiated mode; public worker negotiation is owned by its contract. */
  readonly workerTransport?: PluginWorkerControl;
  readonly signal?: AbortSignal;
  /** Launcher scripts measured into the same identity as the executable. */
  readonly interpretedFiles?: readonly string[];
}

export type { MxcHolderProcess } from "./holder-admission-darwin.js";

/** The started holder, by platform: a Windows holder is the MXC process with its supervised input fence; a macOS holder
 * is the Seatbelt child's streams; a Linux holder is the bwrap child's. */
export type MxcHolderIncarnation =
  | { readonly process: OwnedMxcExtensionProcess; readonly confinement: Extract<SpawnConfinement, "windows-mxc"> }
  | { readonly process: MxcHolderProcess; readonly confinement: Extract<SpawnConfinement, "macos-seatbelt"> }
  | { readonly process: MxcHolderProcess; readonly confinement: Extract<SpawnConfinement, "linux-container"> };

export type MxcConfinedChildSpawn = MxcHolderIncarnation & {
  /** Release only after native termination; failed cleanup retains the listener and token. */
  release(): Promise<void>;
  /** Resolves only once the lifetime, including delegated holders, is verified released. */
  readonly released?: Promise<void>;
  retryRelease?(): Promise<void>;
  quarantineRelease?(): void;
};

// Both declared modes run over the container's own pipes; an undeclared or socket-based worker has no carrier.
function assertMxcWorkerTransport(owner: WorkerEgressOwner, transport?: PluginWorkerControl): void {
  if (owner.role === "worker" && transport !== "stdio-control-v1" && transport !== "output-only-v1") throw new WorkerTransportUnsupportedError();
}

interface NativeHolderBinding {
  readonly plan: object;
  active: boolean;
  readonly descendantAdmission: AbortSignal;
  readonly children: Set<Pick<ReturnType<typeof registerMxcHolderLifetime>, "release" | "retryRelease">>;
  readonly footprint: LiveHolderFootprint;
}
const nativeHolderBindings = new WeakMap<MxcConfinedChildSpawn, NativeHolderBinding>();

/** Whether row 2 still admits descendants of this holder: false from the start of its release. */
export function isMxcConfinedChildLive(holder: MxcConfinedChildSpawn): boolean {
  return nativeHolderBindings.get(holder)?.active === true;
}

/** The co-holder nesting rule, applied before anything is created to a descendant's declared grants against its live
 * parent: no declared path inside the parent's writable roots, and no declared write root above a parent path. Row 2's
 * own check at admission stays the authority, and refuses a parent it never admitted. */
export function assertMxcDescendantOutsideParent(parent: MxcConfinedChildSpawn, grants: { readonly read: readonly string[]; readonly write: readonly string[] }): void {
  withLocalityDecision(() => {
    const binding = nativeHolderBindings.get(parent);
    if (binding === undefined) return;
    if (!binding.active) throw new MxcProcessContractError("Extension parent backend is no longer admitted");
    // The lexical spelling and the admitted target, as for the holder's own footprint.
    const paths = holderPaths();
    const admittedPaths = paths.targets([...grants.read, ...grants.write]);
    const forms = (list: readonly string[]): readonly string[] => [...new Set(list.flatMap(path => {
      const target = admittedPaths.get(path);
      if (target === undefined) throw new MxcProcessContractError("Container filesystem footprint could not be admitted");
      return [paths.normalize(path), target];
    }))];
    const declared: LiveHolderFootprint = { writable: forms(grants.write), paths: forms([...grants.read, ...grants.write]), fixed: [], privateDirectories: [], command: [] };
    const refusal = writableContains(binding.footprint, declared) ?? writableContains(declared, binding.footprint);
    if (refusal !== undefined) throw new MxcDescendantNestingError(refusal);
  });
}
const admittedNativeHolderIdentities = new WeakSet<object>();

/** The path spellings row 2 compares, on the platform it runs on. Windows: lexical and admitted target forms. */
interface HolderPaths {
  normalize(path: string): string;
  /** Each path's resolved target, read in one observation; a path that cannot be admitted maps to undefined. */
  targets(paths: readonly string[]): ReadonlyMap<string, string | undefined>;
  atOrUnder(path: string, root: string): boolean;
  strictlyUnder(path: string, root: string): boolean;
}
const windowsHolderPaths: HolderPaths = Object.freeze({
  normalize: (path: string) => winPath.normalize(path),
  targets: (paths: readonly string[]) => {
    const admitted = admitWindowsLookupPaths(paths, "mxc-launch");
    return new Map(paths.map((path) => [path, admitted.get(path)?.target]));
  },
  atOrUnder: isWindowsPathAtOrUnder,
  strictlyUnder,
});
const darwinHolderPaths: HolderPaths = Object.freeze({
  normalize: posixHolderPaths.normalize,
  targets: (paths: readonly string[]) => new Map(paths.map((path) => [path, posixHolderPaths.target(path)])),
  atOrUnder: posixHolderPaths.atOrUnder,
  strictlyUnder: posixHolderPaths.strictlyUnder,
});
function holderPaths(): HolderPaths {
  return process.platform === "win32" ? windowsHolderPaths : darwinHolderPaths;
}

/** Rechecked before spawn using object identity, size and timestamps. Refusing executables inside any holder's writable
 * root prevents a confined co-holder from making a same-size rewrite and restoring the timestamps. */
function measureExecutableIdentity(command: string): { digest: string; held: MxcHeldImageEntry } {
  return withLocalityDecision(() => {
    const executable = admitWindowsLookupPaths([command], "mxc-launch").get(command);
    if (executable?.kind !== "file" || executable.identity === null || executable.changeTime === null) {
      throw new MxcProcessContractError("Container executable is not a regular file");
    }
    const stat = withLocalityDecision(() => {
      const route = admitLocalRoute(executable.target, { projectMissing: true });
      return route.followedLink ? undefined : localFs.lstatBigint(route.verdict);
    });
    if (!stat?.isFile()) throw new MxcProcessContractError("Container executable is not a regular file");
    const digest = createHash("sha256").update([winPath.normalize(executable.target).toLowerCase(), executable.identity.volumeSerial,
      executable.identity.fileId, executable.changeTime, stat.size, stat.mtimeNs, stat.birthtimeNs].join("\0")).digest("hex");
    const held = { path: executable.target, identity: mxcHeldImageIdentity(executable.identity.volumeSerial, executable.identity.fileId) };
    return { digest, held };
  });
}

/** What a holder that is admitted or still owned (pending, live or quarantined) can write and depends on, in every spelling. */
interface LiveHolderFootprint {
  /** Write grants, HOME, temp and captured write roots. */
  readonly writable: readonly string[];
  /** Every grant, deny, cwd, HOME and temp path whose identity must not be substituted. */
  readonly paths: readonly string[];
  /** The `paths` this holder's own container keeps in place: it can neither write nor replace them, nor rename a folder
   * above them. A macOS profile denies both for every read-only or denied row; on Linux each such row, and each folder
   * between it and the writable root, is a mount point. On Windows only a direct child of a write root counts:
   * a denied one (see `assertMxcNoWritableDenyAncestorExposure`) or an existing protected name held read-only. */
  readonly fixed: readonly string[];
  /** Windows: the object at each `fixed` name held read-only, by lowercase path. Both holders must have admitted the same one. */
  readonly fixedObjects?: ReadonlyMap<string, string>;
  /** HOME and temp: never shareable, so even an equal writable root of another holder is refused. */
  readonly privateDirectories: readonly string[];
  readonly command: readonly string[];
}
const liveHolderFootprints = new Set<LiveHolderFootprint>();

/** Every spelling of every writable root of an extension holder that is admitted or still owned (pending, live or
 * quarantined). Holder adapters (row 5) use it to name an executable or workspace refusal before admission; the nesting
 * check in `spawnMxcConfinedChild` remains the authority. A snapshot: the registry can change after it is taken. */
export function liveMxcHolderWritableRoots(): readonly string[] {
  return Object.freeze([...new Set([...liveHolderFootprints].flatMap((holder) => holder.writable))]);
}

/** A confined co-holder (the parent included) that can write above a path can swap a reparse point there between the
 * host's final identity check and the SDK's native string-path open. Refuse such nesting in BOTH directions, so the
 * outcome does not depend on admission order: a new holder's paths inside a live holder's writable root, and a live
 * holder's paths inside the new holder's writable root. Equal pinned roots are allowed, except for HOME/temp, with
 * the paths inside that both containers keep in place: a writer that holds the same path itself cannot swap it. Every
 * executable must lie outside every live writable root, this holder's own included. */
const SHARED_PATH_REFUSAL = "Container path lies inside another live holder's writable root";
function writableContains(writer: LiveHolderFootprint, target: LiveHolderFootprint): string | undefined {
  for (const root of writer.writable) {
    const paths = holderPaths();
    if (target.command.some((form) => paths.atOrUnder(form, root))) return "Container executable lies inside a holder's writable root";
    if (writer === target) continue;
    if (target.privateDirectories.some((form) => paths.atOrUnder(form, root))) return "Container HOME or temp lies at or inside another live holder's writable root";
    const same = (left: string) => (right: string): boolean => paths.atOrUnder(left, right) && paths.atOrUnder(right, left);
    const shared = target.writable.some(same(root));
    if (target.paths.some((form) => paths.strictlyUnder(form, root)
      && !(shared && writer.fixed.some(same(form)) && target.fixed.some(same(form))
        && writer.fixedObjects?.get(form.toLowerCase()) === target.fixedObjects?.get(form.toLowerCase())))) return SHARED_PATH_REFUSAL;
  }
  return undefined;
}

function assertNoCoHolderNesting(self: LiveHolderFootprint): void {
  for (const holder of new Set([...liveHolderFootprints, self])) {
    const refusal = writableContains(holder, self) ?? (holder === self ? undefined : writableContains(self, holder));
    if (refusal === undefined) continue;
    const name = refusal === SHARED_PATH_REFUSAL ? unequalSharedName(holder, self) ?? unequalSharedName(self, holder) : undefined;
    throw name === undefined ? new MxcProcessContractError(refusal) : new MxcSharedNameError(refusal, name, winPath.dirname(name));
  }
}

/** The protected name in a shared root that `left` holds read-only and `right` does not hold as the same object. */
function unequalSharedName(left: LiveHolderFootprint, right: LiveHolderFootprint): string | undefined {
  return left.paths.find(path => {
    const key = path.toLowerCase(), object = left.fixedObjects?.get(key);
    return object !== undefined && right.fixedObjects?.get(key) !== object
      && [left, right].every(holder => holder.writable.some(root => winPath.relative(winPath.dirname(path), root) === ""));
  });
}

function assertWritesInsideEnvelope(grants: Pick<MxcFilesystemGrants, "readwrite">, ownership: MxcExtensionFilesystemOwnership): void {
  const paths = holderPaths();
  // A macOS grant is ranked in its resolved form, and a captured root may be spelled through a link.
  const roots = process.platform === "win32" ? new Map<string, string | undefined>() : paths.targets(ownership.writeRoots);
  if (grants.readwrite.some((grant) => !ownership.writeRoots.some((root) => paths.atOrUnder(grant, root) || paths.atOrUnder(grant, roots.get(root) ?? root)))) {
    throw new MxcProcessContractError("Container write grant is outside this holder's captured write roots");
  }
}

async function closePinsAfterRefusal(pins: ReturnType<typeof createWindowsPinScope>, refusal: unknown): Promise<never> {
  try {
    await pins.close();
  } catch (teardown) {
    if (teardown !== refusal) log.warn(`Windows path facts teardown failed after holder refusal: ${errorMessage(teardown)}`);
  }
  throw refusal;
}

/** Preparation is per holder, with no session ACL union or fallback after selection. */
export async function spawnMxcConfinedChild(spec: MxcConfinedChildSpec): Promise<MxcConfinedChildSpawn> {
  if ((spec.ownerApprovedMcp || spec.profileHome) && (spec.egressOwner.role !== "mcp-server" || spec.parent
    || spec.profileHome && spec.profileHome !== spec.home)) throw new MxcProcessContractError("Invalid MCP holder scope");
  const { pathRuntime } = spec;
  if (pathRuntime && (process.platform !== "win32" || spec.command !== pathRuntime.image || spec.parent || spec.ownerApprovedMcp
    || spec.managedPython || spec.dependency || (spec.egressOwner.role !== "hook" && spec.egressOwner.role !== "mcp-server"))) {
    throw new MxcImagePathUnverifiedError();
  }
  const approvedDirectoryReads = spec.approvedDirectoryReads ?? [];
  if (approvedDirectoryReads.length > 0 && process.platform !== "win32") {
    throw new PluginDirectoryReadGrantError("plugin-read-root-not-fixed");
  }
  const holdVerifiedPluginDirectoryReadRoot = approvedDirectoryReads.length === 0 ? undefined
    : await (await import("./plugin-directory-read-grants.js")).loadVerifiedPluginDirectoryReadRoot();
  if (holdVerifiedPluginDirectoryReadRoot) {
    for (const grant of approvedDirectoryReads) holdVerifiedPluginDirectoryReadRoot(grant).release();
  }
  const managedPython = spec.managedPython;
  const dependency = spec.dependency;
  const sealed = spec.posixDependency;
  if (sealed) {
    if ((process.platform !== "linux" && process.platform !== "darwin") || spec.egressOwner.role !== "worker"
      || !spec.parent || managedPython || dependency || spec.interpretedFiles?.length || !spec.allowRead?.includes(sealed.pin.root)) {
      throw new MxcProcessContractError("Expected a confined dependency worker");
    }
    sealed.assertBound(spec.egressOwner.pluginId, spec.command);
  }
  if (dependency) {
    if (process.platform !== "win32" || spec.egressOwner.role !== "worker" || !spec.parent || managedPython
      || approvedDirectoryReads.length > 0) throw new MxcImagePathUnverifiedError();
    dependency.assertBound(spec.egressOwner.pluginId, spec.command);
  }
  if (managedPython && (process.platform !== "win32" || spec.egressOwner.role !== "worker" || !spec.parent
    || spec.command !== managedPython.image)) throw new ManagedPythonUnverifiedError();
  if (spec.replacementScope !== undefined) assertMxcHolderReplacementScopeAvailable(spec.replacementScope);
  const userHookOwner = spec.egressOwner.role === "hook" && spec.egressOwner.pluginId === undefined;
  const linux = process.platform === "linux";
  const windows = process.platform === "win32";
  const hostOffline = windows && spec.egressOwner.pluginId === undefined && spec.egressOwner.network === "offline";
  const mcpHolder = spec.requiresMcpHolder && spec.egressOwner.role === "mcp-server" && !spec.parent && getExtensionBackendPlan()?.selectedBackend !== "mxc";
  const windowsHostOwned = windows && (userHookOwner || hostOffline || mcpHolder);
  if (!linux) {
    assertExtensionStartAllowed(hostOffline ? { backend: "mxc", hostOwned: true }
      : userHookOwner ? { backend: "mxc", userHook: true } : mcpHolder ? { backend: "mxc", mcpServer: true } : { backend: "mxc" });
  }
  assertMxcWorkerTransport(spec.egressOwner, spec.workerTransport);
  const currentPlan = windowsHostOwned ? getWindowsHolderBackendPlan : getExtensionBackendPlan;
  const plan = currentPlan();
  // One orchestration on every container platform; the platform supplies its filesystem admission and native start.
  const darwin = process.platform === "darwin";
  const posixHolder = darwin || linux;
  // Linux has no extension plan: its holders run only on the route the boot holder canary proved this app run, and a
  // start is admitted against that proof as Windows and macOS starts are against their plan.
  const linuxReadiness = linux ? requireLinuxOnlineHolderLaunchReadiness() : undefined;
  const linuxRoute = linuxReadiness?.route;
  const currentBackend = (): unknown => linux ? provenLinuxHolderRoute() : currentPlan();
  // Load the Linux holder admission code only on its own route.
  const linuxAdmission = linux ? await import("./holder-admission-linux.js") : undefined;
  const backend = linux ? linuxRoute : plan;
  // A macOS user hook follows the shell setting: the holder route this run proved admits it with extensions off.
  const independentHolder = darwin && (userHookOwner || mcpHolder) && isContainerHolderRouteEnabled("darwin") && getMacHolderCapability()?.state === "ready";
  const extensionReady = plan !== undefined && plan.selectedBackend === "mxc" && plan.readiness === "ready";
  if (!linux && (plan === undefined || !(extensionReady || independentHolder)
    || (darwin ? !isMacExtensionPlan(plan) : process.platform !== "win32" || isMacExtensionPlan(plan)))) {
    throw new MxcProcessContractError("Extension container backend is not ready");
  }
  const route = darwin ? provenSeatbeltHolderRoute() : undefined;
  if (darwin && route === undefined) throw new MxcProcessContractError("Extension container backend is not ready");
  if (posixHolder && (spec.assertRequest !== undefined || spec.stagingRoot === undefined)) {
    throw new MxcProcessContractError(`A ${darwin ? "macOS" : "Linux"} container holder takes its own staging root and no Windows request check`);
  }
  const paths = holderPaths();
  const bootstrap = posixHolder ? undefined : resolveMxcHolderBootstrap();
  const measureWindowsImages = () => {
    if (bootstrap === undefined) throw new MxcProcessContractError("Missing extension holder bootstrap");
    assertMxcBootstrapDigest(bootstrap.path, bootstrap.sha256);
    const outer = measureExecutableIdentity(bootstrap.path);
    const inner = (() => {
      if (!managedPython) return measureExecutableIdentity(spec.command);
      try {
        managedPython.assertCurrent();
        return measureExecutableIdentity(spec.command);
      } catch (error) {
        if (error instanceof ManagedPythonUnverifiedError) throw error;
        throw new ManagedPythonUnverifiedError();
      }
    })();
    const images = [outer, inner];
    return {
      executableIdentity: createHash("sha256").update([
        ...images.map(image => image.digest), ...(spec.interpretedFiles ?? []).map(file => measureExecutableIdentity(file).digest),
      ].join("\0")).digest("hex"),
      images: images.map(image => image.held),
      innerDigest: inner.digest,
    };
  };
  // A runtime root that was not proved private refuses every container start.
  const runtimeRoot = linuxReadiness?.runtimeRoot ?? requireExtensionRuntimeRoot();
  spec = Object.freeze({ ...spec, args: Object.freeze([...spec.args]),
    baseEnv: Object.freeze({ ...spec.baseEnv }), egressOwner: Object.freeze({ ...spec.egressOwner }),
    holderEnv: Object.freeze({ ...(spec.holderEnv ?? {}) }),
    allowRead: Object.freeze([...(spec.allowRead ?? [])]), allowWrite: Object.freeze([...(spec.allowWrite ?? [])]),
    floorPierces: Object.freeze([...(spec.floorPierces ?? [])]),
    filesystemOwnership: Object.freeze({ readRoots: Object.freeze([...spec.filesystemOwnership.readRoots]),
      writeRoots: Object.freeze([...spec.filesystemOwnership.writeRoots]), hostStorageRoots: Object.freeze([...spec.filesystemOwnership.hostStorageRoots]) }),
  });
  assertIssuedContainerHomeInPlace(spec.home);
  // The child writes its HOME: inside the runtime root only as the issuance this start holds (one that lapses refuses
  // the start), beneath its own staging root when it has one, which waives only the runtime declaration; every other
  // declared state refuses it.
  const issuedHome = issuedContainerHome(spec.home);
  const assertHomeOutsideState = (): void => withLocalityDecision(() => {
    const live = heldIssuedContainerHome(issuedHome);
    const staged = live !== undefined && (spec.stagingRoot === undefined
      || (paths.atOrUnder(spec.home, spec.stagingRoot) && !paths.atOrUnder(spec.stagingRoot, spec.home)));
    const homeTarget = paths.targets([spec.home]).get(spec.home);
    if (homeTarget === undefined) throw new MxcProcessContractError("Container filesystem footprint could not be admitted");
    if (!staged && [paths.normalize(spec.home), homeTarget].some((form) => paths.atOrUnder(form, mxcRuntimeRootsArea(runtimeRoot)))) {
      throw new MxcProcessContractError("Container HOME inside the sandbox runtime root is not the one issued to this start");
    }
    // macOS and Linux declare no confinement state paths; their floors deny them.
    if (!posixHolder) assertWriteGrantsOutsideConfinementState([spec.home], declaredConfinementStatePaths(), undefined, staged ? live : undefined);
  });
  const cwdRefusal = () => new MxcProcessContractError("Container working directory admission changed or could not be held");
  // Windows: the admitted cwd's identity, held through native creation. A macOS holder's profile is composed from the
  // cwd at its launch pass and its gate rechecks the footprint, so it takes no handle.
  const cwdIdentity: ShellWorkingDirectoryIdentity | undefined = withWindowsRuntimePathFacts(() => withLocalityDecision(() => {
    assertHomeOutsideState();
    // No working directory inside the runtime root except the launch's own issued HOME itself, by identity.
    if (posixHolder) {
      const cwdTarget = paths.targets([spec.cwd]).get(spec.cwd);
      if (cwdTarget === undefined) throw new MxcProcessContractError("Container filesystem footprint could not be admitted");
      if ([paths.normalize(spec.cwd), cwdTarget].some((form) => paths.atOrUnder(form, mxcRuntimeRootsArea(runtimeRoot))) && !isIssuedContainerHome(spec.cwd, spec.home)) {
        throw new MxcProcessContractError("Container working directory is inside the sandbox runtime root");
      }
      return undefined;
    }
    const lookup = admitWindowsLookupPaths([spec.cwd], "mxc-launch");
    const identity = captureShellWorkingDirectoryIdentity(spec.cwd, lookup);
    if (identity === undefined) throw cwdRefusal();
    if ([winPath.normalize(spec.cwd), identity.realpath].some((form) => isWindowsPathAtOrUnder(form, runtimeRoot)) && !isIssuedContainerHome(spec.cwd, spec.home)) {
      throw new MxcProcessContractError("Container working directory is inside the sandbox runtime root");
    }
    return identity;
  }));
  const windowsCwd = (): ShellWorkingDirectoryIdentity => {
    if (cwdIdentity === undefined) throw cwdRefusal();
    return cwdIdentity;
  };
  const assertCwd = (lookup = admitWindowsLookupPaths([spec.cwd, windowsCwd().realpath], "mxc-launch")): void => {
    const expected = windowsCwd();
    for (const path of new Set([spec.cwd, expected.realpath])) {
      const identity = captureShellWorkingDirectoryIdentity(path, lookup);
      if (identity === undefined || !sameShellWorkingDirectoryIdentity(identity, expected)) throw cwdRefusal();
    }
  };
  const parent = spec.parent === undefined ? undefined : nativeHolderBindings.get(spec.parent);
  const parentAdmission = parent?.descendantAdmission;
  const assertParent = (): void => {
    if (spec.parent === undefined) return;
    if (!parent?.active || parentAdmission?.aborted || parent.plan !== backend) throw new MxcProcessContractError("Extension parent backend is no longer admitted");
  };
  assertParent();
  spec.assertStillValid?.();
  if (!linux) assertManagedChildProcessAdmissionOpen(spec.label);
  // The floor and the admission share one Ave home boundary snapshot.
  const homeBoundary = createAveHomeBoundarySnapshot(undefined, spec.profileHome);
  const holderEnvironment = (proxy: string) => {
    if (!spec.profileHome) return spec.holderEnv;
    const environment = Object.fromEntries(Object.entries(spec.holderEnv ?? {}).map(([key, value]) =>
      [key, value.replaceAll(/\$\{MCP_HOME\}/gu, () => spec.home).replaceAll(/\$\{MCP_PROXY\}/gu, () => proxy)]));
    Object.assign(environment, { XDG_CACHE_HOME: join(spec.home, ".cache"), XDG_CONFIG_HOME: join(spec.home, ".config"),
      XDG_DATA_HOME: join(spec.home, ".local", "share"), XDG_STATE_HOME: join(spec.home, ".local", "state"),
      UV_CACHE_DIR: join(spec.home, ".cache", "uv"), npm_config_cache: join(spec.home, ".npm"),
      NODE_USE_ENV_PROXY: "1" });
    return environment;
  };
  const assertMcpWrites = (writeRoots: readonly string[]) => {
    for (const path of [ ...(spec.approvedWrites ?? []), ...(spec.profileHome ? [spec.profileHome] : []) ]) {
      if (!writeRoots.some(root => paths.atOrUnder(path, root))) {
        throw new MxcProcessContractError("An approved MCP write folder is denied");
      }
    }
  };
  // The person's saved rules, asked at this start.
  const extensionDenies = await extensionFileDenies();
  const ownFolders = [spec.home, spec.temp, ...(spec.stagingRoot === undefined ? [] : [spec.stagingRoot])];
  const notOwn = (path: string) => !ownFolders.some(own => paths.atOrUnder(path, own));
  assertExtensionFoldersOpen(extensionDenies, [spec.command, spec.cwd, ...(posixHolder ? [] : [...(bootstrap === undefined ? [] : [bootstrap.path]),
    ...(spec.interpretedFiles ?? []), ...approvedDirectoryReads.map(grant => grant.canonicalPath)])].filter(notOwn), posixHolder ? [] : (spec.approvedWrites ?? []).filter(notOwn));
  const fileDenies: StartFileDenies = { rules: extensionDenies, own: ownFolders };
  // macOS: the host's floors for this start, captured once; the launch is composed from them before and after the lease.
  const seatbeltFloors: SeatbeltHolderFloors | undefined = darwin
    ? await homeBoundary.run(() => captureSeatbeltHolderFloors({ cwd: spec.cwd, writeRoots: [...(spec.allowWrite ?? [])], floorPierces: [...(spec.floorPierces ?? [])] }, fileDenies, spec.signal))
    : undefined;
  const seatbeltInput = (network: SeatbeltHolderLaunchInput["network"], labels: SeatbeltHolderLaunchInput["labels"]): SeatbeltHolderLaunchInput => ({
    command: spec.command, args: spec.args, cwd: spec.cwd,
    env: seatbeltHolderEnvironment({ baseEnv: spec.baseEnv,
      holderEnv: holderEnvironment(network === "offline" ? "" : network.proxyUrl), home: spec.home, temp: spec.temp, cwd: spec.cwd }),
    readRoots: [...(spec.allowRead ?? [])], writeRoots: [...(spec.allowWrite ?? [])], floorPierces: [...(spec.floorPierces ?? [])],
    network, labels,
  });
  // Linux: the holder's rows from its grants alone, captured once; the launch ranks them again under the placeholder lock.
  const linuxRows: LinuxHolderRows | undefined = linuxAdmission !== undefined && linuxReadiness !== undefined
    ? await homeBoundary.run(() => linuxAdmission.captureLinuxHolderRows({
      readRoots: [...(spec.allowRead ?? [])], writeRoots: [...(spec.allowWrite ?? [])], floorPierces: [...(spec.floorPierces ?? [])],
      // A hook runs once; a plugin child, worker or server lives with its plugin (design 7.1).
      longLived: spec.egressOwner.role !== "hook", ...linuxReadiness, fileDenies, ...(spec.signal === undefined ? {} : { signal: spec.signal }),
    }))
    : undefined;
  const windowsClosed = bootstrap === undefined ? undefined : await closeExtensionFiles(fileDenies, {
    allowRead: [...(spec.allowRead ?? []), bootstrap.path], allowWrite: spec.allowWrite ?? [], floorPierces: spec.floorPierces ?? [],
  }, spec.signal);
  const labels = darwin ? newHolderLabels() : undefined;
  const composeFilesystem = (logNotices: boolean) => withLocalityDecision(() => {
    let admitted: { assertStillValid(): void };
    let grants: Pick<MxcFilesystemGrants, "readwrite" | "readonly" | "denied" | "watched"> & { readonly pins?: readonly string[] };
    let rankedPolicy: { paths: readonly MxcRankedPath[]; configuredWriteDenies: readonly string[] } | undefined;
    let assertWindowsPolicy: (() => void) | undefined;
    let heldNames: readonly MxcRankedPath[] | undefined;
    let ancestorChecked: Pick<MxcFilesystemGrants, "readwrite" | "denied"> | undefined;
    let closedBySavedRules: readonly string[] | undefined;
    let heldApart: readonly string[] | undefined;
    if (seatbeltFloors !== undefined && labels !== undefined) {
      // The same rows the launch renders; the proxy port does not change them.
      const composed = composeSeatbeltHolderLaunch(seatbeltInput("offline", labels), seatbeltFloors).grants;
      grants = composed;
      // What the footprint was measured on: the write grants and the targets of every declared read root and pierce.
      // The carve's enumerated read and deny siblings are left out: they change with unrelated entries (another
      // holder's staging directory appears in a carved folder), and the launch renders the carve as it is at the launch pass.
      const declared = [...(spec.allowRead ?? []), ...(spec.floorPierces ?? []), spec.cwd];
      const measured = (readwrite: readonly string[]): string => JSON.stringify([readwrite, [...paths.targets(declared)]]);
      const ranked = measured(composed.readwrite);
      admitted = { assertStillValid: () => {
        const now = composeSeatbeltHolderLaunch(seatbeltInput("offline", labels), seatbeltFloors).grants;
        if (measured(now.readwrite) !== ranked) throw new MxcProcessContractError("Container filesystem changed after admission");
      } };
    } else if (linuxRows !== undefined && linuxAdmission !== undefined) {
      // The watched names are the launch's own claim, made from the rows it ranks under the placeholder lock.
      const { watched: _launchClaimsWatched, ...ranked } = linuxAdmission.rankLinuxHolderRows(linuxRows);
      grants = ranked;
      // What admission measured: the target of every declared root, pierce and the cwd. Placeholders another run makes
      // meanwhile change the ranking's pins, not these.
      const declared = [...(spec.allowRead ?? []), ...(spec.allowWrite ?? []), ...(spec.floorPierces ?? []), spec.cwd];
      const measured = (): string => JSON.stringify([...paths.targets(declared)]);
      const atAdmission = measured();
      admitted = { assertStillValid: () => {
        if (measured() !== atAdmission) throw new MxcProcessContractError("Container filesystem changed after admission");
      } };
    } else {
      if (bootstrap === undefined) throw new MxcProcessContractError("Missing extension holder bootstrap");
      const windows = admitMxcExtensionFilesystem({
        allowRead: [...(spec.allowRead ?? []), bootstrap.path], allowWrite: [...(spec.allowWrite ?? [])],
        ...(approvedDirectoryReads.length === 0 ? {} : {
          approvedDirectoryReads: approvedDirectoryReads.map(grant => grant.canonicalPath),
        }),
        ...(pathRuntime === undefined ? {} : { denyRead: pathRuntime.denyRead }),
        // Staging gets no .ave carrier on Windows: the absent name is denied, which also covers .ave\commands and .ave\hooks.
        denyWrite: [...getDefaultSensitiveWriteDenyEntries(), ...(spec.stagingRoot === undefined ? [] : [winPath.join(spec.stagingRoot, ".ave")])],
        floorPierces: spec.floorPierces,
      }, spec.filesystemOwnership, spec.stagingRoot, dependency,
        spec.egressOwner.role === "hook" || spec.egressOwner.role === "mcp-server");
      const ranked = rankExtensionFilesystem(windows.model, windowsClosed, model => {
        let rows: readonly MxcRankedPath[] = [];
        const grants = rankMxcFilesystem(model, paths => { rows = paths; });
        return { grants, rows };
      }), { rows } = ranked;
      const { beforeSavedRules } = ranked;
      ({ grants, closedBySavedRules, heldApart } = ranked);
      ancestorChecked = beforeSavedRules.grants;
      if (spec.allowProtectedNameLimitation && spec.parent === undefined && process.env.AVE_PLUGIN_WORKER_CONFINEMENT !== "1") {
        rankedPolicy = { paths: beforeSavedRules.rows, configuredWriteDenies: windows.configuredWriteDenies };
      }
      const { readwrite, readonly } = grants;
      heldNames = rows.filter(({ path, obligation: { identity, kind, polarity } }) => kind !== "missing" && identity !== null
        && polarity.effect === "deny" && polarity.access === "write" && readonly.includes(path)
        && readwrite.every(root => !isWindowsPathAtOrUnder(path, root) || winPath.relative(winPath.dirname(path), root) === ""));
      assertWindowsPolicy = windows.assertStillValid;
      for (const { canonicalPath } of approvedDirectoryReads) {
        const covering = grants.readonly.filter(path => isWindowsPathAtOrUnder(canonicalPath, path));
        if (covering.length !== 1 || winPath.relative(canonicalPath, covering[0]) !== ""
          || grants.readwrite.some(path => isWindowsPathAtOrUnder(canonicalPath, path)
            || isWindowsPathAtOrUnder(path, canonicalPath))) {
          throw new PluginDirectoryReadGrantError("plugin-read-root-protected");
        }
      }
      admitted = { assertStillValid: () => {
        windows.assertStillValid();
        assertMxcNoWritableDenyAncestorExposure(beforeSavedRules.grants);
      } };
    }
    assertWritesInsideEnvelope(grants, spec.filesystemOwnership);
    // The plugin runtime emits this notice once its child has started.
    if (logNotices && spec.egressOwner.role !== "plugin-child") {
      homeBoundary.run(() => {
        for (const notice of userDenyInsidePierceNotices(spec.floorPierces ?? [])) log.warn(notice);
      });
    }
    assertMcpWrites(grants.readwrite);
    assertMxcHolderPrivateDirectories({ home: spec.home, temp: spec.temp, ownership: spec.filesystemOwnership,
      sharedPrivateRoots: [appOwnedSandboxHomeRoot(), appOwnedSandboxTempRoot(), appOwnedTerminalHandoffRoot()], contains: paths.atOrUnder });
    const footprintList = [
      ...grants.readwrite, ...grants.readonly, ...grants.denied, ...(heldApart ?? []), ...spec.filesystemOwnership.writeRoots,
      spec.cwd, ...(cwdIdentity === undefined ? [] : [cwdIdentity.realpath]), spec.home, spec.temp, spec.command,
      ...(bootstrap === undefined ? [] : [bootstrap.path]),
    ];
    let footprintPaths: ReadonlyMap<string, string | undefined>;
    let protectedNameLimitation: ReturnType<typeof inspectMxcProtectedNameLimitation>;
    if (cwdIdentity === undefined) footprintPaths = paths.targets(footprintList);
    else {
      // Windows: the footprint and the cwd identity are read in one observation.
      const checked = ancestorChecked ?? grants;
      const lookup = admitWindowsLookupPaths([...new Set([...footprintList, ...checked.readwrite, ...checked.denied])], "mxc-launch");
      assertCwd(lookup);
      if (rankedPolicy === undefined) assertMxcNoWritableDenyAncestorExposure(checked, lookup);
      else protectedNameLimitation = inspectMxcProtectedNameLimitation(
        checked, lookup, rankedPolicy.paths, spec.stagingRoot, rankedPolicy.configuredWriteDenies);
      footprintPaths = new Map(footprintList.map((path) => [path, lookup.get(path)?.target]));
    }
    const forms = (list: readonly string[]): readonly string[] => Object.freeze([...new Set(list.flatMap(path => {
      const target = footprintPaths.get(path);
      if (target === undefined) throw new MxcProcessContractError("Container filesystem footprint could not be admitted");
      return [paths.normalize(path), target];
    }))]);
    const ownRoots: LiveHolderFootprint = Object.freeze({
      writable: forms([...grants.readwrite, spec.home, spec.temp, ...spec.filesystemOwnership.writeRoots]),
      // A file that only a saved rule closes does not keep two holders of one folder apart. Its rule holds at the path it names.
      paths: forms([...(heldApart ?? [...grants.readwrite, ...grants.readonly, ...grants.denied]), spec.cwd, spec.home, spec.temp]),
      fixed: forms(posixHolder ? [...grants.readonly, ...grants.denied, ...grants.pins ?? []]
        : [...grants.denied.filter((path) => grants.readwrite.some((root) => winPath.relative(winPath.dirname(path), root) === "")),
          ...(heldNames ?? []).map(({ path }) => path)]),
      fixedObjects: new Map((heldNames ?? []).flatMap(({ path, obligation: { identity } }) =>
        forms([path]).map(form => [form.toLowerCase(), `${identity?.volumeSerial}:${identity?.fileId}`]))),
      privateDirectories: forms([spec.home, spec.temp]),
      command: forms(bootstrap === undefined ? [spec.command] : [bootstrap.path, spec.command]),
    });
    return { admitted, grants, closedBySavedRules, ownRoots, footprintPaths, protectedNameLimitation, assertWindowsPolicy };
  });
  const dataDirectory = spec.dataOnlyDirectory;
  const dataIdentity = dataDirectory === undefined ? undefined : await admitWindowsDataDirectory(dataDirectory, spec.signal);
  // Open the pin scope only once preflight reaches filesystem composition. The
  // same scope is handed to the supervisor checks and retired before publication.
  const boundary = {
    run<T extends object>(compose: () => T) {
      const pins = createWindowsPinScope(spec.signal, undefined, getWindowsPathFactsWorkerEntry());
      try {
        return { ...homeBoundary.run(() => pins.run(compose)), pins };
      } catch (refusal) {
        return closePinsAfterRefusal(pins, refusal);
      }
    },
  };
  const prepared = await runWithSandboxWritePreflight(spec.signal, () => boundary.run(() => composeFilesystem(true)));
  const { pins } = prepared;
  try {
    const { admitted, grants, ownRoots, protectedNameLimitation } = prepared;
    const interpreted = posixHolder ? spec.interpretedFiles ?? [] : [];
    // A script's bytes run as much as its interpreter's: a script replaced after admission must refuse the start too.
    const measureIdentity = (expected?: string): string => {
      if (sealed) {
        sealed.assertBound(spec.egressOwner.pluginId, spec.command);
        return sealed.measureIdentity(expected);
      }
      const identity = interpreted.length === 0 ? measurePosixExecutableIdentity(spec.command)
        : createHash("sha256").update([spec.command, ...interpreted].map(measurePosixExecutableIdentity).join("\0")).digest("hex");
      if (expected !== undefined && identity !== expected) throw new MxcProcessContractError("Container executable changed after admission");
      return identity;
    };
    const assertNesting = (): void => assertNoCoHolderNesting(ownRoots);
    assertNesting();
    const assertHolderIdentity = (): void => {
      if (!spec.holder || typeof spec.holder !== "object" || admittedNativeHolderIdentities.has(spec.holder)) {
        throw new MxcProcessContractError("Extension holder incarnation is invalid or already admitted");
      }
    };
    assertHolderIdentity();
    const windowsFootprint = ({ footprintPaths } = prepared) => [...footprintPaths.keys(), ...[...footprintPaths.values()].filter((target): target is string => target !== undefined)];
    const prepareWindowsLaunch = () => {
      if (bootstrap === undefined) throw new MxcProcessContractError("Missing extension holder bootstrap");
      const cwd = windowsCwd().realpath;
      assertNoCoHolderNesting(prepared.ownRoots);
      const lookup = admitWindowsLookupPaths([spec.home, spec.temp], "mxc-launch");
      const home = lookup.get(spec.home), temp = lookup.get(spec.temp);
      if (home?.kind !== "dir" || temp?.kind !== "dir"
        || (spec.stagingRoot !== undefined && (
          (spec.profileHome === undefined && winPath.relative(spec.stagingRoot, spec.home) !== "home") || winPath.relative(spec.stagingRoot, spec.temp) !== "temp"
          || winPath.relative(spec.home, home.target) !== "" || winPath.relative(spec.temp, temp.target) !== ""))) {
        throw new MxcProcessContractError("Container staging HOME and temp could not be verified");
      }
      const measured = measureWindowsImages();
      const request = buildMxcConfinedChildRequest({ ...spec, bootstrap: bootstrap.path,
        imageIdentity: measured.images[1].identity, cwd,
        grants: grants as MxcFilesystemGrants, proxyUrl: "http://127.0.0.1:65535" });
      if (managedPython === undefined) return { request, cwd, ...measured, managedPythonPin: undefined };
      try {
        // Capture the admitted bytes for comparison through the supervisor's image handle.
        const managedPythonImageSha256 = createHash("sha256").update(readFileSync(measured.images[1].path)).digest("hex");
        return { request, cwd, ...measured, managedPythonPin: { managedPythonImage: managedPython.image, managedPythonImageSha256 } };
      } catch {
        throw new ManagedPythonUnverifiedError();
      }
    };
    // Check every MXC refusal knowable without a lease, hold or supervisor here or in preflight before the typed result.
    // See the PR description's F-admission refusal enumeration.
    const admitWindowsRequest = (launch: ReturnType<typeof prepareWindowsLaunch> | undefined, proxyUrl: string,
      signal: AbortSignal | undefined, checkProtectedName = false) => withWindowsRuntimePathFacts(() => withLocalityDecision(() => {
      const bootPlan = isMacExtensionPlan(plan) ? undefined : plan;
      if (bootPlan === undefined) throw new MxcProcessContractError("Extension container backend is not ready");
      signal?.throwIfAborted();
      spec.assertStillValid?.();
      assertParent();
      if (checkProtectedName) prepared.assertWindowsPolicy?.();
      else admitted.assertStillValid();
      if (currentBackend() !== backend) throw new MxcProcessContractError("Extension backend changed before admission");

      assertNoCoHolderNesting(prepared.ownRoots);
      if (launch === undefined || bootstrap === undefined) throw new MxcProcessContractError("Missing Windows extension launch");
      const { cwd, executableIdentity, images } = launch;
      const network = launch.request.network;
      if (network === undefined) throw new MxcProcessContractError("Missing extension network policy");
      const request = spec.profileHome ? buildMxcConfinedChildRequest({
        ...spec, bootstrap: bootstrap.path, imageIdentity: images[1].identity, cwd,
        grants: grants as MxcFilesystemGrants, proxyUrl, holderEnv: holderEnvironment(proxyUrl),
      }) : { ...launch.request, network: { ...network, runtimeConfig: { networkProxy: proxyUrl } } };
      const admissionInput = { request, holder: spec.holder, executableIdentity, bootPlan };
      spec.assertRequest?.(structuredClone(request), cwd);
      const admission = createMxcExtensionAdmission(admissionInput);
      if (checkProtectedName) {
        // Recheck all independent refusals before exposing a host-eligible result.
        if (requireExtensionRuntimeRoot() !== runtimeRoot) {
          throw new MxcProcessContractError("Extension backend changed before admission");
        }
        assertMxcExtensionSupervisorPreflight(request, runtimeRoot, windowsFootprint());
        assertManagedChildProcessAdmissionOpen(spec.label);
        assertMxcHolderLifetimeAdmissionOpen();
        assertHomeOutsideState();
        assertCwd();
        if (grants.watched !== undefined) assertMxcWatchedRowsCurrent(grants.watched);
      }
      return { request, admissionInput, admission, cwd, images };
    }));
    const isExternalImage = () => {
      if (!spec.allowExternalImageLimitation || spec.parent !== undefined
        || process.platform !== "win32" || process.env.AVE_PLUGIN_WORKER_CONFINEMENT === "1") return false;
      const resources = getConfiguredHostResources();
      return resources?.isPackaged === true && /^[a-z]:\\.*\.(?:exe|com)$/iu.test(spec.command)
        && !isWindowsPathAtOrUnder(spec.command, winPath.dirname(resources.resourcePath));
    };
    const externalImage = isExternalImage();
    const windowsLaunch = posixHolder ? undefined : withWindowsRuntimePathFacts(() => withLocalityDecision(prepareWindowsLaunch));
    // An external program is no limitation for a contained path runtime, but together with a protected name it still refuses.
    if (protectedNameLimitation !== undefined || (externalImage && !pathRuntime)) {
      // Only the lease-owned port is unavailable. Check the request with the longest valid endpoint.
      admitWindowsRequest(windowsLaunch, "http://127.0.0.1:65535", spec.signal, true);
      if (externalImage && protectedNameLimitation !== undefined) {
        throw new MxcWritableDenyAncestorError(protectedNameLimitation.denied, protectedNameLimitation.grant);
      }
      throw protectedNameLimitation ?? new MxcExternalImageLimitationError(spec.command);
    }
    if (dataDirectory !== undefined) admitWindowsRequest(windowsLaunch, "http://127.0.0.1:65535", spec.signal);
    assertMxcHolderLifetimeAdmissionOpen(spec.replacementScope);
    const controller = new AbortController();
    const signal = spec.signal ? AbortSignal.any([spec.signal, controller.signal]) : controller.signal;
    const egress = openEgressInvocation(spec.egressOwner, { abortSignal: signal });
    let lease: { close(): Promise<void> } | undefined;
    let linuxStaging: LinuxHolderStaging | undefined;
    let native: MxcHolderProcess | undefined;
    let windowsProcess: OwnedMxcExtensionProcess | undefined;
    const disposeNative = (retry: boolean) => retry && windowsProcess ? windowsProcess.retryDisposal() : native?.dispose();
    let cwdHold: HeldWindowsDirectory | undefined;
    let dataHold: HeldWindowsDirectory | undefined;
    const approvedReadHolds: HeldPluginDirectoryReadRoot[] = [];
    let directoryReadSupervisor: DirectoryReadSupervisorIdentity | undefined;
    const watchedClaim = grants.watched === undefined ? undefined : claimMxcWatchedRows(grants.watched, { commandId: egress.token });
    let binding: NativeHolderBinding | undefined;
    let starting: Promise<unknown> | undefined;
    let settleStartup!: () => void;
    const startupSettled = new Promise<void>((resolve) => { settleStartup = resolve; });
    let lifetime: ReturnType<typeof registerMxcHolderLifetime>;
    // A macOS start that was refused with an unverified stop: the holder is quarantined with its footprint and port.
    let startCleanupFailure: unknown;
    // The caller's abort after admission releases the holder, which disposes the native process.
    const releaseOnAbort = (): void => {
      void lifetime.release().catch((error: unknown) => { log.warn(`Extension cleanup failed: ${String(error)}`); });
    };
    try {
      lifetime = registerMxcHolderLifetime(spec.label, async (retryDisposal) => {
        spec.signal?.removeEventListener("abort", releaseOnAbort);
        // Start cancellation immediately, then retain ownership until startup adopts
        // any late native handle and settles. Parent teardown owns this pending slot.
        const earlyDispose = disposeNative(retryDisposal);
        void earlyDispose?.catch(() => {});
        await startupSettled;
        const results = await Promise.allSettled([
          ...[...(binding?.children ?? [])].map(child => retryDisposal ? child.retryRelease() : child.release()),
          earlyDispose ?? disposeNative(retryDisposal),
        ]);
        const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
        if (startCleanupFailure !== undefined) failures.push(startCleanupFailure);
        if (failures.length) throw new MxcProcessCleanupError("Extension tree cleanup is unverified", { cause: new AggregateError(failures) });
        await cwdHold?.release();
        await dataHold?.release();
        for (const hold of approvedReadHolds.splice(0).reverse()) hold.release();
        if (directoryReadSupervisor) {
          // A failed write leaves the durable fence in place even though this host verified cleanup.
          try {
            const { recordPluginDirectoryReadSupervisorRelease } = await import("./plugin-directory-read-grant-store.js");
            await recordPluginDirectoryReadSupervisorRelease(directoryReadSupervisor);
          } catch (error) {
            log.warn(`Extension directory read release could not be recorded: ${errorMessage(error)}`);
          }
        }
        const staging = linuxStaging;
        if (staging) {
          await runLinuxCleanup("Linux holder endpoint cleanup failed", [() => lease?.close(), async () => {
            try {
              await staging.remove();
            } catch (error) {
              // The user hook's native stop was verified above. A leftover endpoint directory must not retain its HOME.
              if (!userHookOwner || native === undefined) throw error;
              log.warn(`Linux user hook staging removal failed: ${errorMessage(error)}`);
            }
          }]);
        } else await lease?.close();
        egress.release();
        // Holder release is a detection point. A holder has no command result: the next sandboxed command's result carries the receipt.
        try {
          const notice = await watchedClaim?.release();
          if (notice !== undefined) deferWatchedReceipt(notice);
        } catch (error) {
          log.warn(errorMessage(error));
          if (error instanceof WatchedQuarantineError) deferWatchedReceipt(error.message);
          if (spec.replacementScope !== undefined) throw error;
        }
        await spec.releaseStaging?.();
        admittedNativeHolderIdentities.delete(spec.holder);
        liveHolderFootprints.delete(ownRoots);
        if (spec.parent) nativeHolderBindings.get(spec.parent)?.children.delete(lifetime);
      }, {
        ...(spec.replacementScope === undefined ? {} : { replacementScope: spec.replacementScope }),
        ...(spec.deferUnverifiedTermination ? { deferUnverified: spec.deferUnverifiedTermination } : {}),
        revoke: () => {
          if (binding) binding.active = false;
          controller.abort();
        },
      });
      admittedNativeHolderIdentities.add(spec.holder);
      // Owned from registration until verified termination, so a concurrent admission sees these roots.
      liveHolderFootprints.add(ownRoots);
      if (spec.parent) nativeHolderBindings.get(spec.parent)!.children.add(lifetime);
    } catch (error) { egress.release(); throw error; }
    try {
      spec.onLifetimeRegistered?.(lifetime.released);
      const assertHolder = (phase?: "create") => {
        signal.throwIfAborted();
        spec.assertStillValid?.(phase);
        spec.assertDirectoryReadAuthorityCurrent?.();
        assertParent();
        admitted.assertStillValid();
        if (currentBackend() !== backend) throw new MxcProcessContractError("Extension backend changed before admission");
      };
      const assertDataHold = (): void => {
        if (dataDirectory !== undefined && (!dataHold?.isHeld() || dataHold.source === undefined
          || windowsDataDirectoryIdentity(dataDirectory, dataHold.facts) !== dataIdentity)) {
          throw new MxcProcessContractError("Marketplace data directory hold is unavailable");
        }
      };
      if (dataDirectory !== undefined) {
        dataHold = await holdWindowsDirectory(dataDirectory, true);
        assertDataHold();
      }
      // A macOS or Linux holder whose stop is unverified keeps its port or socket bound and refusing until quit.
      let proxyUrl = "";
      if (linuxAdmission !== undefined) {
        // The holder owns its staging folder and a separate short path for its proxy socket.
        linuxStaging = await linuxAdmission.createLinuxHolderStaging();
        lease = await openMxcEgressSocketLease(egress.token, () => withLocalityDecision(assertHolder),
          { holdPortAfterRelease: true, socketPath: linuxStaging.socketPath });
      } else {
        const leasePins = createWindowsPinScope(egressInvocationAbortSignal(egress.token), () => {
          if (egressInvocationOwner(egress.token) !== egress.owner) {
            throw new Error("Container egress invocation ended during preparation");
          }
        }, getWindowsPathFactsWorkerEntry());
        let pinsRetired = false;
        const checkHolder = () => withLocalityDecision(assertHolder);
        try {
          const portLease = await openMxcEgressLease(egress.token,
            () => pinsRetired ? withWindowsRuntimePathFacts(checkHolder) : leasePins.run(checkHolder),
            darwin ? { holdPortAfterRelease: true } : { beforePublish: async () => {
              await leasePins.close();
              pinsRetired = true;
            } });
          lease = portLease;
          proxyUrl = portLease.url;
          await leasePins.close();
        } catch (refusal) {
          await closePinsAfterRefusal(leasePins, refusal);
        }
      }
      const recheck = (when: string): void => {
        assertParent();
        if (signal.aborted) throw new MxcProcessContractError("Extension start was cancelled");
        spec.assertStillValid?.();
        admitted.assertStillValid();
        assertManagedChildProcessAdmissionOpen(spec.label);
        if (currentBackend() !== backend) throw new MxcProcessContractError(`Extension backend changed ${when}`);
        assertNesting();
        assertHomeOutsideState();
      };
      let child!: MxcHolderProcess;
      if (linuxAdmission !== undefined && linuxRows !== undefined && linuxRoute !== undefined && linuxStaging !== undefined) {
        const identity = withLocalityDecision(() => {
          assertHolder();
          assertNesting();
          return measureIdentity();
        });
        const staging = linuxStaging;
        starting = linuxAdmission.startLinuxContainerHolder({
          label: spec.label, route: linuxRoute, rows: linuxRows, staging,
          ...(sealed ? { sealed: { worker: sealed, identity } } : {}),
          argv: [spec.command, ...spec.args], cwd: spec.cwd,
          env: seatbeltHolderEnvironment({ baseEnv: spec.baseEnv, holderEnv: holderEnvironment(`http://127.0.0.1:${LINUX_HOLDER_BRIDGE_PORT}`),
            home: spec.home, temp: spec.temp, cwd: spec.cwd }),
          proxySocket: "staging", commandId: egress.token,
          assertGrants: (ranked) => {
            assertWritesInsideEnvelope(ranked, spec.filesystemOwnership);
            assertMcpWrites(ranked.readwrite);
          },
          recheck: () => withLocalityDecision(() => {
            recheck("before native creation");
            measureIdentity(identity);
          }),
          signal: parentAdmission === undefined ? signal : AbortSignal.any([signal, parentAdmission]),
        }).then((holder) => { child = linuxAdmission.linuxHolderProcess(holder); native = child; }, (error: unknown) => {
          if (error instanceof MxcProcessCleanupError) startCleanupFailure = error;
          throw error;
        });
        await starting;
      } else if (darwin && seatbeltFloors !== undefined && labels !== undefined && route !== undefined) {
        // One synchronous pass: revalidation, nesting and the executable measured on the same observations.
        const { launch, identity } = withLocalityDecision(() => {
          spec.assertStillValid?.();
          admitted.assertStillValid();
          if (currentBackend() !== backend) throw new MxcProcessContractError("Extension backend changed before admission");
          const launch = composeSeatbeltHolderLaunch(seatbeltInput({ proxyUrl }, labels), seatbeltFloors);
          assertNesting();
          return { launch, identity: measureIdentity() };
        });
        // Between the gate and the ready byte, a revocation stops the holder at once instead of at the post-start recheck.
        const revokeStart = new AbortController();
        const revoke = (): void => revokeStart.abort();
        const checkStart = (): void => {
          try {
            withLocalityDecision(() => {
              recheck("during native start");
              measureIdentity(identity);
            });
          } catch { revoke(); }
        };
        const unsubscribe = [onSandboxStatusChanged(checkStart), onMxcHolderLifetimeAdmissionSealed(revoke)];
        for (const admission of [signal, parentAdmission]) admission?.addEventListener("abort", revoke, { once: true });
        // The launch gate holds the holder until this recheck passed; the gate then compares the launch record with this digest.
        starting = startSeatbeltHolder(launch, {
          label: spec.label, helper: route.helper, launchers: route.launchers, admittedDigest: launch.digest,
          ...(sealed ? { verifyBeforeLaunch: sealed.verifyBeforeLaunch } : {}),
          assertStillValid: () => withLocalityDecision(() => {
            recheck("before native creation");
            measureIdentity(identity);
          }),
          egress: { release: egress.release, lease },
          revoked: revokeStart.signal,
        }).then((holder) => { child = seatbeltHolderProcess(holder); native = child; }, (error: unknown) => {
          if (error instanceof MxcProcessCleanupError) startCleanupFailure = error;
          throw error;
        });
        try {
          await starting;
        } finally {
          for (const stop of unsubscribe) stop();
          for (const admission of [signal, parentAdmission]) admission?.removeEventListener("abort", revoke);
        }
      } else {
        const { request, admissionInput, admission, images } = admitWindowsRequest(windowsLaunch, proxyUrl, signal);
        const currentIdentity = () => {
          const measured = measureWindowsImages();
          if (managedPython && measured.innerDigest !== windowsLaunch?.innerDigest) throw new ManagedPythonUnverifiedError();
          return { ...admissionInput, executableIdentity: measured.executableIdentity };
        };
        const assertPreparation = (phase?: "create") => {
          assertHolder(phase);
          assertManagedChildProcessAdmissionOpen(spec.label);
          if (!cwdHold?.isHeld()) throw cwdRefusal();
          assertDataHold();
          for (const hold of approvedReadHolds) hold.assertCurrent();
          assertCwd();
        };
        let spent = false;
        let owned!: OwnedMxcExtensionProcess;
        // Readiness is this holder's own start: admitted only once its ready frame carries the start evidence for this request.
        // A refusal here can follow native creation; the catch below disposes it through the lifetime owner.
        await admitMxcExtensionStart(admission, { ...admissionInput, signal, start: (startSignal) => starting = (async () => {
          const hold = await pinShellWorkingDirectory(windowsCwd(), true);
          if (hold === undefined) throw cwdRefusal();
          cwdHold = hold;
          if (holdVerifiedPluginDirectoryReadRoot) {
            for (const grant of approvedDirectoryReads) approvedReadHolds.push(holdVerifiedPluginDirectoryReadRoot(grant));
          }
          if (spec.beforeCreate) {
            withWindowsRuntimePathFacts(() => withLocalityDecision(() => {
              recheck("before native creation");
              assertPreparation();
              assertMxcExtensionAdmission(admission, currentIdentity());
            }));
            startSignal.throwIfAborted();
            await spec.beforeCreate();
          }
          startSignal.throwIfAborted();
          owned = await spawnMxcExtensionProcess(request, {
            cwdHold: hold,
            ...windowsLaunch?.managedPythonPin,
            ...(dependency === undefined ? {} : { sealedDependency: dependency.pin }),
            ...(pathRuntime === undefined ? {} : { pathRuntimeImage: pathRuntime.image }),
            ...(dataHold === undefined ? {} : { dataHold }),
            ...(prepared.closedBySavedRules === undefined ? {} : { closedBySavedRules: prepared.closedBySavedRules }),
            ...(approvedReadHolds.length === 0 ? {} : {
              approvedReadHolds,
              recordDirectoryReadSupervisor: async (pid: number) => {
                const { liveDirectoryReadSupervisor } = await import("./windows-directory-read-supervisor.js");
                const supervisor = liveDirectoryReadSupervisor(pid);
                if (!supervisor) throw new PluginDirectoryReadGrantError("plugin-read-root-unverified");
                const { recordPluginDirectoryReadSupervisor } = await import("./plugin-directory-read-grant-store.js");
                await recordPluginDirectoryReadSupervisor(approvedDirectoryReads.map(grant => grant.grantId), supervisor);
                directoryReadSupervisor = supervisor;
              },
            }),
            signal: startSignal,
            onOwned: (process) => {
              windowsProcess = native = process;
              spec.onWindowsProcessOwned?.(process);
            },
            onLifecycle: (event) => {
              if (event.type !== "creating") return;
              const leaves = [event.imageChain.at(-1), event.originalImageChain?.at(-1)];
              for (const [index, expected] of images.entries()) {
                if (index === 1 && (spec.ownerApprovedMcp || pathRuntime)) continue;
                const actual = leaves[index];
                if (!actual || winPath.relative(actual.path, expected.path) !== "" || actual.identity !== expected.identity) {
                  if (index === 1 && managedPython) throw new ManagedPythonUnverifiedError();
                  throw new MxcImagePathUnverifiedError();
                }
              }
            },
            paths: windowsFootprint(),
            supervisorPins: pins,
            beforeSupervisor: () => withLocalityDecision(() => {
              assertPreparation();
              assertNesting();
              assertMxcExtensionAdmission(admission, currentIdentity());
            }),
            beforeSpawn: () => {
              const assertBeforeSpawn = () => {
                const create = () => consumeMxcExtensionAdmission(admission, currentIdentity(), () => {
                  assertPreparation("create");
                  assertNesting();
                  assertHomeOutsideState();
                });
                const attempt = spec.windowsAttempt;
                if (attempt) {
                  attempt.commitCreate({
                    route: "mxc", create,
                    authorize: () => spec.assertDefinitionCurrent?.({
                      command: spec.command, args: spec.args, cwd: spec.cwd,
                      environment: Object.fromEntries(Object.entries(spec.baseEnv).filter((entry): entry is [string, string] => entry[1] !== undefined)),
                    }),
                    bindExit: () => lifetime.termination.then(verified => verified ? "verified" : "unconfirmed"),
                  });
                } else create();
              };
              withWindowsRuntimePathFacts(() => {
                if (watchedClaim === undefined) withLocalityDecision(assertBeforeSpawn);
                else watchedClaim.start(assertBeforeSpawn);
              });
              spent = true;
            },
            watchRelease: revoke => {
              const check = () => {
                try {
                  withLocalityDecision(() => {
                    assertPreparation();
                    assertNesting();
                    assertMxcExtensionAdmission(admission, currentIdentity(), spent);
                  });
                } catch { revoke(); }
              };
              const unsubscribe = [onWindowsContainerEvidenceChanged(check), onSandboxStatusChanged(check),
                onMxcHolderLifetimeAdmissionSealed(revoke)];
              if (spec.assertDirectoryReadAuthorityCurrent) unsubscribe.push(onPluginDirectoryReadGrantsChanged(check));
              parentAdmission?.addEventListener("abort", revoke, { once: true });
              if (parentAdmission?.aborted) revoke();
              return () => {
                parentAdmission?.removeEventListener("abort", revoke);
                for (const stop of unsubscribe) stop();
              };
            },
          });
          if (!hold.isHeld()) throw cwdRefusal();
          assertDataHold();
          await hold.release();
          cwdHold = undefined;
          return owned.startEvidence;
        })() });
        child = owned;
        windowsProcess = owned;
      }
      native = child;
      await pins.close();
      withWindowsRuntimePathFacts(() => withLocalityDecision(() => {
        spec.assertStillValid?.();
        spec.assertDirectoryReadAuthorityCurrent?.();
        if (signal.aborted) throw new MxcProcessContractError("Extension start was cancelled");
        assertParent();
        admitted.assertStillValid();
        assertManagedChildProcessAdmissionOpen(spec.label);
        if (currentBackend() !== backend) throw new MxcProcessContractError("Extension backend changed during native start");
      }));
      const descendantAdmission = parentAdmission === undefined ? signal : AbortSignal.any([signal, parentAdmission]);
      binding = { plan: backend as object, active: true, descendantAdmission, children: new Set(), footprint: ownRoots };
      const incarnation: MxcHolderIncarnation = windowsProcess !== undefined ? { process: windowsProcess, confinement: "windows-mxc" }
        : linux ? { process: child, confinement: "linux-container" } : { process: child, confinement: "macos-seatbelt" };
      const result: MxcConfinedChildSpawn = Object.freeze({
        ...incarnation, release: lifetime.release, released: lifetime.released, quarantineRelease: lifetime.quarantine,
        ...(windowsProcess === undefined ? {} : { retryRelease: lifetime.retryRelease }),
      });
      nativeHolderBindings.set(result, binding);
      spec.signal?.addEventListener("abort", releaseOnAbort, { once: true });
      // Revocation closes descendant admission even when termination cannot be established.
      void child.completion.then(() => result.release(), () => result.release()).catch((error: unknown) => {
        log.warn(`Extension cleanup failed: ${String(error)}`);
      });
      settleStartup();
      return result;
    } catch (error) {
      // The registry waits for late startup to adopt any native owner before it can finish release.
      if (starting === undefined) settleStartup();
      else void starting.then(settleStartup, settleStartup);
      try {
        if (spec.replacementScope === undefined) {
          await startupSettled;
          await lifetime.release();
        } else {
          // A hook observes teardown for one policy budget. Pending cleanup retains its staging
          // and replacement scope through the same registry release.
          await raceWithTimeout(lifetime.release(), containerHolderStopMs(),
            () => new Error("Extension startup cleanup deadline exceeded"));
        }
      } catch (cause) {
        throw new MxcProcessCleanupError("Extension holder cleanup remains owned by shutdown", { cause: new AggregateError([error, cause]) });
      }
      throw error;
    }
  } catch (refusal) {
    return closePinsAfterRefusal(pins, refusal);
  }
}

// The ordinary adapter admits only host starts. Native holder callers use spawnMxcConfinedChild.
export async function spawnConfinedChild(spec: ConfinedChildSpec): Promise<ConfinedChildSpawn> {
  const extensionPlan = process.platform === "win32" ? getExtensionBackendPlan() : undefined;
  if (extensionPlan?.readiness === "checking" || extensionPlan?.readiness === "rejected") {
    throw new MxcExtensionReadinessRefusedError();
  }
  if (extensionPlan?.selectedBackend === "mxc") {
    assertMxcWorkerTransport(spec.egressOwner);
    throw new MxcNativeEntryRequiredError();
  }
  spec.assertStillValid?.();
  const offline = spec.egressOwner.network === "offline";
  assertExtensionStartAllowed(offline ? { hostOwned: true }
    : { ...(spec.extensionStart ? { start: { ...spec.extensionStart, spend: false } } : {}) });
  if (offline || spec.requireWrap || spec.requireProcessGroupReaper) {
    throw new MxcNativeEntryRequiredError();
  }
  await spec.refreshStillValid?.();
  spec.assertStillValid?.(process.platform === "win32" ? "create" : undefined, "unconfined");
  assertManagedChildProcessAdmissionOpen(spec.label);
  const env = { ...spec.baseEnv, ...spec.extraEnv };
  const program = resolveHostProgram(spec.command, env);
  const create = () => {
    assertExtensionStartAllowed(spec.extensionStart ? { start: { ...spec.extensionStart, spend: true } } : { commit: true });
    return spawn(program, [...spec.args], {
      stdio: spec.stdio ?? ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      env,
      ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
    });
  };
  const child = spec.windowsAttempt?.createChild("legacy", create) ?? create();
  spec.onSpawn?.(child);
  trackManagedChildProcess(child, { label: spec.label });
  return { child, confinement: "unconfined", stdin: child.stdin, stdout: child.stdout };
}
