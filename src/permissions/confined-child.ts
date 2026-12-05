import type { WindowsExtensionInvocation } from "./windows-extension-launch.js";
import type { WindowsExtensionAttempt } from "./windows-extension-lifecycle.js";
// Per-command deny arrays replace the shared boot floor, even when empty; this primitive always restates it so children cannot regain secret reads. Callers provide allow paths only.
import { spawn, type ChildProcess, type SpawnOptions, type StdioOptions } from "node:child_process";
import { assertSrtWinSpawnIntegrity, srtWinSpawnEnvironment } from "./srt-win-integrity.js";
import { resolveHostProgram } from "../shared/host-program-path.js";
import { raceWithTimeout } from "../shared/abortable-deadline.js";
import { containerHolderStopMs } from "../shared/tool-timeout-policy.js";
import { win32SystemBinary } from "../shared/windows-system-path.js";
import { existsSync } from "node:fs";
import { admitLocalRoute, localFs, withLocalityDecision } from "../shared/local-path-io.js";
import { createHash } from "node:crypto";
import { extname, join, win32 as winPath } from "node:path";
import type { Readable, Writable } from "node:stream";

import {
  ensureSandboxTempPrincipalDir,
  getDefaultSensitiveReadDenyPaths,
  getDefaultSensitiveWriteDenyEntries,
  isOfflineProcessConfinementActive,
  isPluginWorkerConfinementActive,
  assertExtensionStartAllowed,
  admitMxcExtensionFilesystem,
  appOwnedSandboxHomeRoot,
  appOwnedSandboxTempRoot,
  appOwnedTerminalHandoffRoot,
  runWithSandboxWritePreflight,
  userDenyInsidePierceNotices,
  wrapWorkerCommand,
  type SandboxTempPrincipal,
  type WrapOptions,
} from "./asrt-sandbox.js";
import { createAveHomeBoundarySnapshot } from "./ave-home-boundary-snapshot.js";
import { admitWindowsLookupPaths } from "./admitted-obligation.js";
import { captureShellWorkingDirectoryIdentity, pinShellWorkingDirectory, sameShellWorkingDirectoryIdentity, type ShellWorkingDirectoryIdentity } from "./shell-working-directory-identity.js";
import { holdWindowsDirectory, type HeldWindowsDirectory } from "../shared/windows-path-facts.js";
import { openEgressInvocation, type EgressInvocation, type WorkerEgressOwner } from "./egress-invocations.js";
import {
  getExtensionBackendPlan,
  getMacHolderCapability,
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
import { admitWindowsDataDirectory, windowsDataDirectoryIdentity } from "./windows-data-directory.js";
import { assertMxcWatchedRowsCurrent, claimMxcWatchedRows, deferWatchedReceipt, WatchedQuarantineError } from "./windows-watched-rows.js";
import { assertMxcExtensionSupervisorPreflight, spawnMxcExtensionProcess, type OwnedMxcExtensionProcess } from "./mxc-extension-process.js";
import { assertMxcNoWritableDenyAncestorExposure, inspectMxcProtectedNameLimitation } from "./mxc-ranked-holder-filesystem.js";
import {
  MxcExternalImageLimitationError,
  MxcImagePathUnverifiedError,
  MxcExtensionReadinessRefusedError,
  MxcNativeEntryRequiredError,
  MxcProcessCleanupError,
  MxcProcessContractError,
  MxcWritableDenyAncestorError,
  WorkerTransportUnsupportedError,
} from "./mxc-extension-errors.js";
import { admitMxcExtensionStart, assertMxcExtensionAdmission, assertMxcReleaseGateEvidence, createMxcExtensionAdmission, consumeMxcExtensionAdmission, onMxcReleaseGateChanged } from "./mxc-extension-admission.js";
import { getWindowsContainerBackendLossEpoch, onWindowsContainerEvidenceChanged } from "./windows-confinement-evidence.js";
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
import { requireMxcContainerStartRoot } from "./mxc-runtime-root.js";
import { assertIssuedContainerHomeInPlace, heldIssuedContainerHome, isIssuedContainerHome, issuedContainerHome } from "./sandbox-home-registry.js";
import { assertWriteGrantsOutsideConfinementState, declaredConfinementStatePaths } from "./confinement-state-paths.js";
import { assertMxcHolderPrivateDirectories, type MxcExtensionFilesystemOwnership } from "./mxc-filesystem-ownership.js";
import { isSandboxWrapperEnvKey } from "../tools/safe-env.js";
import {
  assertManagedChildProcessAdmissionOpen,
  spawnGatedManagedProcess,
  trackManagedChildProcess,
} from "../main/managed-child-processes.js";
import { buildLauncherEnvironment, prepareSandboxTargetLaunch, type SandboxTargetLaunch } from "./launcher-environment.js";
import { createLogger } from "../lib/logger.js";
import { errorMessage } from "../shared/error-message.js";
import { mainDir } from "../main/main-paths.js";
import {
  assertRelayRequest,
  batchFileRefusal,
  CHILD_RELAY_TRANSPORT_ARG,
  relayStdioOverLoopback,
  type RelayRequest,
} from "../plugins/isolation/child-loopback-link.js";

const log = createLogger("confined-child");

// Where the confined child runtime's entry lives: the reference runtime a plugin child runs, and the stdio relay a Windows sandboxed process runs through. Resolved from `mainDir`, NOT from this module's own `import.meta.url`: the main process is an esbuild bundle with code splitting, so this file executes from `main.js` or from a hashed `chunks/*.js` and has no fixed relationship to any emitted sibling. `main-paths.ts` is the one place that answers "where are the runtime assets", and `plugin-child-main` is registered as its own esbuild entry point so an actual file exists there to run.
export function resolvePluginChildEntryPath(): string {
  return join(mainDir, "plugin-child-main.js");
}

// How long a relayed Windows process has to start and announce its listener.
const WINDOWS_RELAY_CONNECT_TIMEOUT_MS = 30_000;

// Node's symlink-preserving flags, for the host's own runtime on the Windows sandboxed launch and for any Node program a relay starts. Node otherwise `realpath`s a module path in JavaScript, which `lstat`s every ancestor directory, and the `srt-sandbox` account may not list the user-profile directories above `<AVE_HOME>` (measured: `EPERM: lstat` on the first one, with the plugin's own grant held). What they give up is resolving symlinks inside the program's own tree: a symlinked file loads under its link's path, and dependencies reached through links (pnpm's layout) resolve from the link's location.
export const NODE_PRESERVE_SYMLINK_FLAGS = ["--preserve-symlinks", "--preserve-symlinks-main"] as const;

// Relay target env separately because sandbox spawn env is not forwarded. Exclude runtime-owned PATH/PATHEXT, proxy/CA and GIT_CONFIG_* overlays, TMPDIR, USERNAME and ELECTRON_RUN_AS_NODE; preserve the sandbox's own values.
export function srtWinTargetEnv(
  baseEnv: NodeJS.ProcessEnv,
  extraEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...baseEnv, ...extraEnv })) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (SRT_WIN_OWN_ENV.has(lower) || lower.startsWith("git_config_") || isSandboxWrapperEnvKey(name)) continue;
    env[name] = value;
  }
  return env;
}

const SRT_WIN_OWN_ENV = new Set(["path", "pathext", "tmpdir", "electron_run_as_node", "username"]);

// How the child's filesystem access is granted. `allow-list` puts the paths in the ASRT command itself (macOS seatbelt, Linux bwrap `--bind`). `deny-only` is Windows, where reachability is an ACL question decided outside the wrap — a grant against a holder process the caller owns for the process's lifetime (`windows-acl-grant-holder.ts`; a worker in `worker-spawn.ts`, a plugin child in `spawnConfinedPluginChild`) — so the wrap carries the deny floor and nothing else: passing allow paths there would imply a confinement the wrap does not perform. An offline service uses it on every platform, with no write roots.
type ConfinementGrantMode = "allow-list" | "deny-only";

export interface ConfinedChildSpec {
  readonly command: string;
  readonly args: readonly string[];
  // Used for the managed-child registration and in errors.
  readonly label: string;
  // Whose plugin-owned code this is, for egress attribution: while the sandbox is active the wrap carries an egress token (`egress-invocations.ts`) minted for this owner, and every proxy deny of the child is audited under it. The token lives as long as the child.
  readonly egressOwner: WorkerEgressOwner;
  readonly grantMode: ConfinementGrantMode;
  readonly requireWrap?: boolean;
  readonly requireProcessGroupReaper?: boolean;
  // Ignored under `deny-only`, where ACLs grant reachability instead.
  readonly allowRead?: readonly string[];
  readonly allowWrite?: readonly string[];
  // Whose temp directory the child gets: the plugin it belongs to. Required under `allow-list`, where the wrap grants that directory alone and sets the child's `TMPDIR` to it; ignored under `deny-only`, where the sandbox HOME's own `TEMP`/`TMP` is already per process (`sandbox-process-home.ts`).
  readonly tempPrincipal?: SandboxTempPrincipal;
  // The child may write INSIDE each write root but not unlink, rename or replace the root itself, its temp directory included. For a child whose write roots are directories the host created and keeps resolving — a plugin's data root above all — so that the child cannot `rmdir` one and leave a link in its place. Carried to the wrap as `PerCommandFilesystem.pinWriteRoots` (`asrt-sandbox.ts`), the one place every wrap of plugin-owned code pins its roots.
  readonly pinWriteRoots?: boolean;
  // The reads, among `allowRead`, this child may hold inside the protected read floor: a plugin's declared `hostDirectory` that pierces it. Carried to the wrap as `PerCommandFilesystem.floorPierces`; absent, none.
  readonly floorPierces?: readonly string[];
  // Refuse the child the plugins root beyond the protected floor, its own directories re-allowed through `allowRead`. Carried to the wrap as `PerCommandFilesystem.denyPluginsRoot` (`asrt-sandbox.ts`), which says why and why Windows refuses it: set only under `allow-list`.
  readonly denyPluginsRoot?: boolean;
  // Secret-stripped base environment the child starts from.
  readonly baseEnv: NodeJS.ProcessEnv;
  // Overlaid last — the sandbox process HOME, which must win.
  readonly extraEnv?: Record<string, string>;
  // Checked before and after the wrap. Throw to abort. Windows uses this for holder-process liveness: the ACL grant is only real while the holder is alive, so a holder that died between the grant and the spawn would otherwise produce a child believed to be confined by a grant that no longer exists.
  readonly assertStillValid?: (phase?: "create", confinement?: SpawnConfinement) => void;
  // Refresh asynchronous authority after launch preparation; the synchronous fence below still runs immediately before spawn.
  readonly refreshStillValid?: () => Promise<void>;
  // Called the instant the wrap succeeds, BEFORE the spawn. The wrap increments ASRT per-command state (the Linux active-sandbox count and proxy refcount). From that moment a later failure must decrement it, and only the caller knows how its own cleanup is arranged — so this is where the caller records that the wrap happened.
  readonly onWrapped?: () => void;
  readonly onSpawn?: (child: ChildProcess) => void;
  // The child's standard streams. Defaults to `["ignore", "pipe", "pipe"]`, so a caller with no use for stdin does not hand an idle descriptor into a confined process. Both callers pipe stdin today, for different reasons: the JS plugin child is a JSON-RPC server whose pipes the host owns, and the plugin worker's stdin is the host's liveness pipe (see `worker-spawn.ts`) — it carries no bytes and closes only when the host process is gone.
  readonly stdio?: StdioOptions;
  // Windows direct children require exact cmd flags with delayed expansion off; checked tokens are not escaped. Refuse sandboxed spawns without this or a relay: the default inner shell loses stdin/env/exit status and may not wait for GUI children. Other platforms/unwrapped paths ignore this mode.
  readonly windowsShell?: "cmd";
  // Environment set ON the `"cmd"` command line, ahead of the command. srt-win gives the target the sandbox account's profile environment plus its own proxy overlay, never `baseEnv`/`extraEnv`, so a variable that must exist before the binary starts — `ELECTRON_RUN_AS_NODE` — can only arrive this way. Values are held to the same check as the tokens. Requires `windowsShell: "cmd"`.
  readonly windowsCommandLineEnv?: Readonly<Record<string, string>>;
  // Use returned relay streams rather than child pipes to preserve stdin, env, cwd and runtime symlink flags. Require piped stdin/stdout and exclude direct shell/env options; other platforms/unwrapped paths keep the original command.
  readonly windowsStdio?: "relay";
  // The authenticated request is the target create boundary, after the wrapper has started.
  readonly assertRelayAdmission?: () => void;
  readonly windowsAttempt?: WindowsExtensionAttempt;
  readonly windowsStartSignal?: AbortSignal;
  // The child's working directory; on the relay, the program's too. srt-win refuses one the sandbox account cannot read, and a Windows sandboxed spawn without one is refused.
  readonly cwd?: string;
  /** The per-start consent of an extension start nothing confines; this spawn spends it. */
  readonly extensionStart?: Omit<ExtensionStartPresentation, "spend">;
}

// The wrap a spawn actually applied — never the `features.pluginWorkerConfinement` setting. A child spawned unwrapped is `unconfined` whatever the setting says, because "confined" is a claim about this process, and only the wrap makes it true. One value per substrate ASRT wraps with.
// `windows-mxc` is a per-holder Microsoft Execution Container started through `spawnMxcConfinedChild`. Its holder adapter reports it only after the native spawn AND its own transport setup (the plugin protocol handshake) succeed, and stops reporting it when authority is revoked; `MxcConfinedChildSpawn.confinement` carries the value, never a boot plan.
// `linux-container` is a Linux holder on the system bwrap started from the pinned launcher's recorded call
// (`holder-admission-linux.ts`); `linux-bubblewrap` stays the wrap's.
export type SpawnConfinement = "macos-sandbox" | "linux-bubblewrap" | "windows-srt" | "windows-mxc" | "macos-seatbelt" | "linux-container" | "unconfined";

// A spawned, registered child and the wrap it runs under.
export interface ConfinedChildSpawn {
  readonly child: ChildProcess;
  readonly confinement: SpawnConfinement;
  // Where the caller writes the program's input and reads its output: the child's own pipes, except through the Windows relay, where they are the relay's (see ConfinedChildSpec.windowsStdio). `null` where the corresponding stdio entry is not a pipe.
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
}

/** Native holders use owned streams and completion, never a fabricated ChildProcess. */
export interface MxcConfinedChildSpec extends Pick<ConfinedChildSpec,
  "command" | "args" | "label" | "egressOwner" | "allowRead" | "allowWrite" | "floorPierces" | "assertStillValid" | "baseEnv"> {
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
  readonly holder: object;
  readonly parent?: MxcConfinedChildSpawn;
  /** The adapter's own check of the exact request, on a snapshot, before the receipt is minted. A throw refuses the start. */
  readonly assertRequest?: (request: ContainerRequest, admittedCwd: string) => void;
  /** This caller can consider a trusted host start after a qualifying Windows MXC refusal. */
  readonly allowProtectedNameLimitation?: boolean;
  readonly allowExternalImageLimitation?: boolean;
  /** Retain a synchronous re-proof for the host create gate while the adapter owns staging. */
  /** Windows-only lifecycle barrier after MXC admission and before process creation. */
  readonly beforeCreate?: () => Promise<void>;
  readonly windowsAttempt?: WindowsExtensionAttempt;
  readonly assertDefinitionCurrent?: (prepared: WindowsExtensionInvocation) => void;
  /** Host adapter's negotiated mode; public worker negotiation is owned by its contract. */
  readonly workerTransport?: PluginWorkerControl;
  readonly signal?: AbortSignal;
  /** POSIX: files the command interprets (a `#!` script); measured into the executable identity with the command. */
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
};

// Both declared modes run over the container's own pipes; an undeclared or socket-based worker has no carrier.
function assertMxcWorkerTransport(owner: WorkerEgressOwner, transport?: PluginWorkerControl): void {
  if (owner.role === "worker" && transport !== "stdio-control-v1" && transport !== "output-only-v1") throw new WorkerTransportUnsupportedError();
}

interface NativeHolderBinding {
  readonly plan: object;
  active: boolean;
  readonly descendantAdmission: AbortSignal;
  readonly children: Set<{ release(): Promise<void> }>;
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
    const declared: LiveHolderFootprint = { writable: forms(grants.write), paths: forms([...grants.read, ...grants.write]), privateDirectories: [], command: [] };
    const refusal = writableContains(binding.footprint, declared) ?? writableContains(declared, binding.footprint);
    if (refusal !== undefined) throw new MxcProcessContractError(refusal);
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
 * holder's paths inside the new holder's writable root. Equal pinned roots are allowed, except for HOME/temp. Every
 * executable must lie outside every live writable root, this holder's own included. */
function writableContains(writer: LiveHolderFootprint, target: LiveHolderFootprint): string | undefined {
  for (const root of writer.writable) {
    const paths = holderPaths();
    if (target.command.some((form) => paths.atOrUnder(form, root))) return "Container executable lies inside a holder's writable root";
    if (writer === target) continue;
    if (target.privateDirectories.some((form) => paths.atOrUnder(form, root))) return "Container HOME or temp lies at or inside another live holder's writable root";
    if (target.paths.some((form) => paths.strictlyUnder(form, root))) return "Container path lies inside another live holder's writable root";
  }
  return undefined;
}

function assertNoCoHolderNesting(self: LiveHolderFootprint): void {
  for (const holder of new Set([...liveHolderFootprints, self])) {
    const refusal = writableContains(holder, self) ?? (holder === self ? undefined : writableContains(self, holder));
    if (refusal !== undefined) throw new MxcProcessContractError(refusal);
  }
}

function assertWritesInsideEnvelope(grants: Pick<MxcFilesystemGrants, "readwrite">, ownership: MxcExtensionFilesystemOwnership): void {
  const paths = holderPaths();
  // A macOS grant is ranked in its resolved form, and a captured root may be spelled through a link.
  const roots = process.platform === "win32" ? new Map<string, string | undefined>() : paths.targets(ownership.writeRoots);
  if (grants.readwrite.some((grant) => !ownership.writeRoots.some((root) => paths.atOrUnder(grant, root) || paths.atOrUnder(grant, roots.get(root) ?? root)))) {
    throw new MxcProcessContractError("Container write grant is outside this holder's captured write roots");
  }
}

/** Preparation is per holder, with no session ACL union or fallback after selection. */
export async function spawnMxcConfinedChild(spec: MxcConfinedChildSpec): Promise<MxcConfinedChildSpawn> {
  if (spec.replacementScope !== undefined) assertMxcHolderReplacementScopeAvailable(spec.replacementScope);
  const userHookOwner = spec.egressOwner.role === "hook" && spec.egressOwner.pluginId === undefined;
  const linux = process.platform === "linux";
  if (!linux) {
    assertExtensionStartAllowed(process.platform === "darwin" && userHookOwner ? { backend: "mxc", userHook: true } : { backend: "mxc" });
  }
  assertMxcWorkerTransport(spec.egressOwner, spec.workerTransport);
  const plan = getExtensionBackendPlan();
  // One orchestration on every container platform; the platform supplies its filesystem admission and native start.
  const darwin = process.platform === "darwin";
  const posixHolder = darwin || linux;
  // Linux has no extension plan: its holders run only on the route the boot holder canary proved this app run, and a
  // start is admitted against that proof as Windows and macOS starts are against their plan.
  const linuxReadiness = linux ? requireLinuxOnlineHolderLaunchReadiness() : undefined;
  const linuxRoute = linuxReadiness?.route;
  const currentBackend = (): unknown => linux ? provenLinuxHolderRoute() : getExtensionBackendPlan();
  // Load the Linux holder admission code only on its own route.
  const linuxAdmission = linux ? await import("./holder-admission-linux.js") : undefined;
  const backend = linux ? linuxRoute : plan;
  // A macOS user hook follows the shell setting: the holder route this run proved admits it with extensions off.
  const userHookOnHolderRoute = darwin && userHookOwner && isContainerHolderRouteEnabled("darwin") && getMacHolderCapability()?.state === "ready";
  const extensionReady = plan !== undefined && plan.selectedBackend === "mxc" && plan.readiness === "ready";
  if (!linux && (plan === undefined || !(extensionReady || userHookOnHolderRoute)
    || (darwin ? !isMacExtensionPlan(plan) : process.platform !== "win32" || isMacExtensionPlan(plan)))) {
    throw new MxcProcessContractError("Extension container backend is not ready");
  }
  const route = darwin ? provenSeatbeltHolderRoute() : undefined;
  if (darwin && route === undefined) throw new MxcProcessContractError("Extension container backend is not ready");
  if (posixHolder && (spec.assertRequest !== undefined || spec.stagingRoot === undefined)) {
    throw new MxcProcessContractError(`A ${darwin ? "macOS" : "Linux"} container holder takes its own staging root and no Windows request check`);
  }
  const paths = holderPaths();
  // Checked before filesystem admission, the egress invocation and the lease. macOS has no build-time record; its
  // readiness is the boot check's proof (lead decision L2).
  if (!posixHolder) assertMxcReleaseGateEvidence();
  const bootstrap = posixHolder ? undefined : resolveMxcHolderBootstrap();
  const measureWindowsImages = () => {
    if (bootstrap === undefined) throw new MxcProcessContractError("Missing extension holder bootstrap");
    assertMxcBootstrapDigest(bootstrap.path, bootstrap.sha256);
    const images = [measureExecutableIdentity(bootstrap.path), measureExecutableIdentity(spec.command)];
    return {
      executableIdentity: createHash("sha256").update(images.map(image => image.digest).join("\0")).digest("hex"),
      images: images.map(image => image.held),
    };
  };
  // A runtime root that was not proved private refuses every container start.
  const runtimeRoot = linuxReadiness?.runtimeRoot ?? requireMxcContainerStartRoot();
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
    if (!staged && [paths.normalize(spec.home), homeTarget].some((form) => paths.atOrUnder(form, runtimeRoot))) {
      throw new MxcProcessContractError("Container HOME inside the sandbox runtime root is not the one issued to this start");
    }
    // macOS and Linux declare no confinement state paths; their floors deny them.
    if (!posixHolder) assertWriteGrantsOutsideConfinementState([spec.home], declaredConfinementStatePaths(), undefined, staged ? live : undefined);
  });
  const cwdRefusal = () => new MxcProcessContractError("Container working directory admission changed or could not be held");
  // Windows: the admitted cwd's identity, held through native creation. A macOS holder's profile is composed from the
  // cwd at its launch pass and its gate rechecks the footprint, so it takes no handle.
  const cwdIdentity: ShellWorkingDirectoryIdentity | undefined = withLocalityDecision(() => {
    assertHomeOutsideState();
    // No working directory inside the runtime root except the launch's own issued HOME itself, by identity.
    if (posixHolder) {
      const cwdTarget = paths.targets([spec.cwd]).get(spec.cwd);
      if (cwdTarget === undefined) throw new MxcProcessContractError("Container filesystem footprint could not be admitted");
      if ([paths.normalize(spec.cwd), cwdTarget].some((form) => paths.atOrUnder(form, runtimeRoot)) && !isIssuedContainerHome(spec.cwd, spec.home)) {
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
  });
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
  const boundary = createAveHomeBoundarySnapshot();
  // macOS: the host's floors for this start, captured once; the launch is composed from them before and after the lease.
  const seatbeltFloors: SeatbeltHolderFloors | undefined = darwin
    ? await boundary.run(() => captureSeatbeltHolderFloors({ cwd: spec.cwd, writeRoots: [...(spec.allowWrite ?? [])] }, spec.signal))
    : undefined;
  const seatbeltInput = (network: SeatbeltHolderLaunchInput["network"], labels: SeatbeltHolderLaunchInput["labels"]): SeatbeltHolderLaunchInput => ({
    command: spec.command, args: spec.args, cwd: spec.cwd,
    env: seatbeltHolderEnvironment({ baseEnv: spec.baseEnv, holderEnv: spec.holderEnv, home: spec.home, temp: spec.temp, cwd: spec.cwd }),
    readRoots: [...(spec.allowRead ?? [])], writeRoots: [...(spec.allowWrite ?? [])], floorPierces: [...(spec.floorPierces ?? [])],
    network, labels,
  });
  // Linux: the holder's rows from its grants alone, captured once; the launch ranks them again under the placeholder lock.
  const linuxRows: LinuxHolderRows | undefined = linuxAdmission !== undefined && linuxReadiness !== undefined
    ? await boundary.run(() => linuxAdmission.captureLinuxHolderRows({
      readRoots: [...(spec.allowRead ?? [])], writeRoots: [...(spec.allowWrite ?? [])], floorPierces: [...(spec.floorPierces ?? [])],
      // A hook runs once; a plugin child, worker or server lives with its plugin (design 7.1).
      longLived: spec.egressOwner.role !== "hook", ...linuxReadiness, ...(spec.signal === undefined ? {} : { signal: spec.signal }),
    }))
    : undefined;
  const labels = darwin ? newHolderLabels() : undefined;
  const backendLossEpoch = getWindowsContainerBackendLossEpoch();
  const composeFilesystem = (logNotices: boolean) => withLocalityDecision(() => {
    let admitted: { assertStillValid(): void };
    let grants: Pick<MxcFilesystemGrants, "readwrite" | "readonly" | "denied" | "watched">;
    let rankedPolicy: { paths: readonly MxcRankedPath[]; configuredWriteDenies: readonly string[] } | undefined;
    let assertWindowsPolicy: (() => void) | undefined;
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
        // Staging gets no .ave carrier on Windows: the absent name is denied, which also covers .ave\commands and .ave\hooks.
        denyWrite: [...getDefaultSensitiveWriteDenyEntries(), ...(spec.stagingRoot === undefined ? [] : [winPath.join(spec.stagingRoot, ".ave")])],
        floorPierces: spec.floorPierces, denyPluginsRoot: true, pinWriteRoots: true,
      }, spec.filesystemOwnership, spec.stagingRoot);
      grants = rankMxcFilesystem(windows.model, spec.allowProtectedNameLimitation && spec.parent === undefined
        && process.env.AVE_PLUGIN_WORKER_CONFINEMENT !== "1"
        ? paths => { rankedPolicy = { paths, configuredWriteDenies: windows.configuredWriteDenies }; } : undefined);
      assertWindowsPolicy = windows.assertStillValid;
      const ranked = grants;
      admitted = { assertStillValid: () => {
        windows.assertStillValid();
        assertMxcNoWritableDenyAncestorExposure(ranked);
      } };
    }
    assertWritesInsideEnvelope(grants, spec.filesystemOwnership);
    // The plugin runtime emits this notice once its child has started.
    if (logNotices && spec.egressOwner.role !== "plugin-child") {
      boundary.run(() => {
        for (const notice of userDenyInsidePierceNotices(spec.floorPierces ?? [])) log.warn(notice);
      });
    }
    assertMxcHolderPrivateDirectories({ home: spec.home, temp: spec.temp, ownership: spec.filesystemOwnership,
      sharedPrivateRoots: [appOwnedSandboxHomeRoot(), appOwnedSandboxTempRoot(), appOwnedTerminalHandoffRoot()], contains: paths.atOrUnder });
    const footprintList = [
      ...grants.readwrite, ...grants.readonly, ...grants.denied, ...spec.filesystemOwnership.writeRoots,
      spec.cwd, ...(cwdIdentity === undefined ? [] : [cwdIdentity.realpath]), spec.home, spec.temp, spec.command,
      ...(bootstrap === undefined ? [] : [bootstrap.path]),
    ];
    let footprintPaths: ReadonlyMap<string, string | undefined>;
    let protectedNameLimitation: ReturnType<typeof inspectMxcProtectedNameLimitation>;
    if (cwdIdentity === undefined) footprintPaths = paths.targets(footprintList);
    else {
      // Windows: the footprint and the cwd identity are read in one observation.
      const lookup = admitWindowsLookupPaths(footprintList, "mxc-launch");
      assertCwd(lookup);
      if (rankedPolicy === undefined) assertMxcNoWritableDenyAncestorExposure(grants, lookup);
      else protectedNameLimitation = inspectMxcProtectedNameLimitation(
        grants, lookup, rankedPolicy.paths, spec.stagingRoot, backendLossEpoch, rankedPolicy.configuredWriteDenies);
      footprintPaths = new Map(footprintList.map((path) => [path, lookup.get(path)?.target]));
    }
    const forms = (list: readonly string[]): readonly string[] => Object.freeze([...new Set(list.flatMap(path => {
      const target = footprintPaths.get(path);
      if (target === undefined) throw new MxcProcessContractError("Container filesystem footprint could not be admitted");
      return [paths.normalize(path), target];
    }))]);
    const ownRoots: LiveHolderFootprint = Object.freeze({
      writable: forms([...grants.readwrite, spec.home, spec.temp, ...spec.filesystemOwnership.writeRoots]),
      paths: forms([...grants.readwrite, ...grants.readonly, ...grants.denied, spec.cwd, spec.home, spec.temp]),
      privateDirectories: forms([spec.home, spec.temp]),
      command: forms(bootstrap === undefined ? [spec.command] : [bootstrap.path, spec.command]),
    });
    return { admitted, grants, ownRoots, footprintPaths, protectedNameLimitation, assertWindowsPolicy };
  });
  const dataDirectory = spec.dataOnlyDirectory;
  const dataIdentity = dataDirectory === undefined ? undefined : admitWindowsDataDirectory(dataDirectory);
  const prepared = await runWithSandboxWritePreflight(spec.signal, () => boundary.run(() => composeFilesystem(true)));
  const { admitted, grants, ownRoots, protectedNameLimitation } = prepared;
  const interpreted = posixHolder ? spec.interpretedFiles ?? [] : [];
  // A script's bytes run as much as its interpreter's: a script replaced after admission must refuse the start too.
  const measureIdentity = interpreted.length === 0 ? measurePosixExecutableIdentity
      : (command: string): string => createHash("sha256")
        .update([command, ...interpreted].map(measurePosixExecutableIdentity).join("\0")).digest("hex");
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
        winPath.relative(spec.stagingRoot, spec.home) !== "home" || winPath.relative(spec.stagingRoot, spec.temp) !== "temp"
        || winPath.relative(spec.home, home.target) !== "" || winPath.relative(spec.temp, temp.target) !== ""))) {
      throw new MxcProcessContractError("Container staging HOME and temp could not be verified");
    }
    const request = buildMxcConfinedChildRequest({ ...spec, bootstrap: bootstrap.path, cwd,
      grants: grants as MxcFilesystemGrants, proxyUrl: "http://127.0.0.1:65535" });
    return { request, cwd, ...measureWindowsImages() };
  };
  // Check every MXC refusal knowable without a lease, hold or supervisor here or in preflight before the typed result.
  // See the PR description's F-admission refusal enumeration.
  const admitWindowsRequest = (launch: ReturnType<typeof prepareWindowsLaunch> | undefined, proxyUrl: string,
    signal: AbortSignal | undefined, checkProtectedName = false) => withLocalityDecision(() => {
    const bootPlan = isMacExtensionPlan(plan) ? undefined : plan;
    if (bootPlan === undefined) throw new MxcProcessContractError("Extension container backend is not ready");
    signal?.throwIfAborted();
    spec.assertStillValid?.();
    assertParent();
    if (checkProtectedName) prepared.assertWindowsPolicy?.();
    else admitted.assertStillValid();
    if (currentBackend() !== backend) throw new MxcProcessContractError("Extension backend changed before admission");

    assertNoCoHolderNesting(prepared.ownRoots);
    if (launch === undefined) throw new MxcProcessContractError("Missing Windows extension launch");
    const { cwd, executableIdentity, images } = launch;
    const network = launch.request.network;
    if (network === undefined) throw new MxcProcessContractError("Missing extension network policy");
    const request = { ...launch.request, network: { ...network, runtimeConfig: { networkProxy: proxyUrl } } };
    const admissionInput = { request, holder: spec.holder, executableIdentity, bootPlan };
    spec.assertRequest?.(structuredClone(request), cwd);
    const admission = createMxcExtensionAdmission(admissionInput);
    if (checkProtectedName) {
      // Recheck all independent refusals before exposing a host-eligible result.
      if (getWindowsContainerBackendLossEpoch() !== backendLossEpoch || requireMxcContainerStartRoot() !== runtimeRoot) {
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
  });
  const isExternalImage = () => {
    if (!spec.allowExternalImageLimitation || spec.parent !== undefined
      || process.platform !== "win32" || process.env.AVE_PLUGIN_WORKER_CONFINEMENT === "1") return false;
    const resources = getConfiguredHostResources();
    return resources?.isPackaged === true && /^[a-z]:\\.*\.(?:exe|com)$/iu.test(spec.command)
      && !isWindowsPathAtOrUnder(spec.command, winPath.dirname(resources.resourcePath));
  };
  const externalImage = isExternalImage();
  const windowsLaunch = posixHolder ? undefined : withLocalityDecision(prepareWindowsLaunch);
  if (protectedNameLimitation !== undefined || externalImage) {
    // Only the lease-owned port is unavailable. Check the request with the longest valid endpoint.
    admitWindowsRequest(windowsLaunch, "http://127.0.0.1:65535", spec.signal, true);
    if (externalImage && protectedNameLimitation !== undefined) {
      throw new MxcWritableDenyAncestorError(protectedNameLimitation.denied, protectedNameLimitation.grant);
    }
    throw protectedNameLimitation ?? new MxcExternalImageLimitationError(spec.command, backendLossEpoch);
  }
  if (dataDirectory !== undefined) admitWindowsRequest(windowsLaunch, "http://127.0.0.1:65535", spec.signal);
  assertMxcHolderLifetimeAdmissionOpen(spec.replacementScope);
  const controller = new AbortController();
  const signal = spec.signal ? AbortSignal.any([spec.signal, controller.signal]) : controller.signal;
  const egress = openEgressInvocation(spec.egressOwner, { abortSignal: signal });
  let lease: { close(): Promise<void> } | undefined;
  let linuxStaging: LinuxHolderStaging | undefined;
  let native: MxcHolderProcess | undefined;
  let cwdHold: HeldWindowsDirectory | undefined;
  let dataHold: HeldWindowsDirectory | undefined;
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
    lifetime = registerMxcHolderLifetime(spec.label, async () => {
      spec.signal?.removeEventListener("abort", releaseOnAbort);
      // Start cancellation immediately, then retain ownership until startup adopts
      // any late native handle and settles. Parent teardown owns this pending slot.
      const earlyDispose = native?.dispose();
      void earlyDispose?.catch(() => {});
      await startupSettled;
      const results = await Promise.allSettled([
        ...[...(binding?.children ?? [])].map((child) => child.release()),
        ...(earlyDispose ? [earlyDispose] : native ? [native.dispose()] : []),
      ]);
      const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (startCleanupFailure !== undefined) failures.push(startCleanupFailure);
      if (failures.length) throw new MxcProcessCleanupError("Extension tree cleanup is unverified", { cause: new AggregateError(failures) });
      await cwdHold?.release();
      await dataHold?.release();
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
    const assertHolder = (phase?: "create") => {
      signal.throwIfAborted();
      spec.assertStillValid?.(phase);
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
      const portLease = await openMxcEgressLease(egress.token, () => withLocalityDecision(assertHolder), darwin ? { holdPortAfterRelease: true } : {});
      lease = portLease;
      proxyUrl = portLease.url;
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
    let windowsProcess: OwnedMxcExtensionProcess | undefined;
    if (linuxAdmission !== undefined && linuxRows !== undefined && linuxRoute !== undefined && linuxStaging !== undefined) {
      const identity = withLocalityDecision(() => {
        assertHolder();
        assertNesting();
        return measureIdentity(spec.command);
      });
      const staging = linuxStaging;
      starting = linuxAdmission.startLinuxContainerHolder({
        label: spec.label, route: linuxRoute, rows: linuxRows, staging,
        argv: [spec.command, ...spec.args], cwd: spec.cwd,
        env: seatbeltHolderEnvironment({ baseEnv: spec.baseEnv, holderEnv: spec.holderEnv, home: spec.home, temp: spec.temp, cwd: spec.cwd }),
        proxySocket: "staging", commandId: egress.token,
        assertGrants: (ranked) => assertWritesInsideEnvelope(ranked, spec.filesystemOwnership),
        recheck: () => withLocalityDecision(() => {
          recheck("before native creation");
          if (measureIdentity(spec.command) !== identity) throw new MxcProcessContractError("Container executable changed after admission");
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
        return { launch, identity: measureIdentity(spec.command) };
      });
      // Between the gate and the ready byte, a revocation stops the holder at once instead of at the post-start recheck.
      const revokeStart = new AbortController();
      const revoke = (): void => revokeStart.abort();
      const checkStart = (): void => {
        try {
          withLocalityDecision(() => {
            recheck("during native start");
            if (measureIdentity(spec.command) !== identity) throw new MxcProcessContractError("Container executable changed after admission");
          });
        } catch { revoke(); }
      };
      const unsubscribe = [onSandboxStatusChanged(checkStart), onMxcHolderLifetimeAdmissionSealed(revoke)];
      for (const admission of [signal, parentAdmission]) admission?.addEventListener("abort", revoke, { once: true });
      // The launch gate holds the holder until this recheck passed; the gate then compares the launch record with this digest.
      starting = startSeatbeltHolder(launch, {
        label: spec.label, helper: route.helper, launchers: route.launchers, admittedDigest: launch.digest,
        assertStillValid: () => withLocalityDecision(() => {
          recheck("before native creation");
          if (measureIdentity(spec.command) !== identity) throw new MxcProcessContractError("Container executable changed after admission");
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
      const currentIdentity = () => ({ ...admissionInput, executableIdentity: measureWindowsImages().executableIdentity });
      const assertPreparation = (phase?: "create") => {
        assertHolder(phase);
        assertManagedChildProcessAdmissionOpen(spec.label);
        if (!cwdHold?.isHeld()) throw cwdRefusal();
        assertDataHold();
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
        if (spec.beforeCreate) {
          withLocalityDecision(() => {
            recheck("before native creation");
            assertPreparation();
            assertMxcExtensionAdmission(admission, currentIdentity());
          });
          startSignal.throwIfAborted();
          await spec.beforeCreate();
        }
        startSignal.throwIfAborted();
        owned = await spawnMxcExtensionProcess(request, {
          cwdHold: hold,
          ...(dataHold === undefined ? {} : { dataHold }),
          signal: startSignal,
          onOwned: (process) => { native = process; },
          onLifecycle: (event) => {
            if (event.type !== "creating") return;
            const leaves = [event.imageChain.at(-1), event.originalImageChain?.at(-1)];
            if (images.some((expected, index) => {
              const actual = leaves[index];
              return !actual || winPath.relative(actual.path, expected.path) !== "" || actual.identity !== expected.identity;
            })) throw new MxcImagePathUnverifiedError();
          },
          paths: windowsFootprint(),
          beforeSupervisor: () => withLocalityDecision(() => {
            assertPreparation();
            assertNesting();
            assertMxcExtensionAdmission(admission, currentIdentity());
          }),
          beforeSpawn: () => {
            const assertBeforeSpawn = () => {
              assertPreparation("create");
              assertNesting();
              assertHomeOutsideState();
              const create = () => consumeMxcExtensionAdmission(admission, currentIdentity());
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
            if (watchedClaim === undefined) withLocalityDecision(assertBeforeSpawn);
            else watchedClaim.start(assertBeforeSpawn);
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
            const unsubscribe = [onMxcReleaseGateChanged(check), onWindowsContainerEvidenceChanged(check), onSandboxStatusChanged(check),
              onMxcHolderLifetimeAdmissionSealed(revoke)];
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
    withLocalityDecision(() => {
      spec.assertStillValid?.();
      if (signal.aborted) throw new MxcProcessContractError("Extension start was cancelled");
      assertParent();
      admitted.assertStillValid();
      assertManagedChildProcessAdmissionOpen(spec.label);
      if (currentBackend() !== backend) throw new MxcProcessContractError("Extension backend changed during native start");
    });
    const descendantAdmission = parentAdmission === undefined ? signal : AbortSignal.any([signal, parentAdmission]);
    binding = { plan: backend as object, active: true, descendantAdmission, children: new Set(), footprint: ownRoots };
    const incarnation: MxcHolderIncarnation = windowsProcess !== undefined ? { process: windowsProcess, confinement: "windows-mxc" }
      : linux ? { process: child, confinement: "linux-container" } : { process: child, confinement: "macos-seatbelt" };
    const result: MxcConfinedChildSpawn = Object.freeze({ ...incarnation, release: lifetime.release });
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
}

// Only active confinement wraps and marks a child; inactive spawn leaves no confinement marker. If failure follows onWrapped, caller cleanup owns the already-incremented runtime state.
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
  const stdio = spec.stdio ?? ["ignore", "pipe", "pipe"];
  if (spec.windowsStdio === "relay") assertRelayableSpec(spec, stdio);

  const { executable, args, env, confinement, relayRequest, egress, targetLaunch } = await resolveSpawnLine(spec);
  let child: ChildProcess;
  const assertStillValid = (phase?: "create"): void => {
    spec.assertStillValid?.(phase, confinement);
    assertManagedChildProcessAdmissionOpen(spec.label);
    if (spec.requireWrap && !isPluginWorkerConfinementActive()) {
      throw new Error(`[confined-child] ${spec.label}: child requires active confinement`);
    }
  };
  const noteSpawn = (running: ChildProcess): void => {
    targetLaunch?.sendEnvironment(running);
    spec.onSpawn?.(running);
    if (egress === undefined) return;
    if (process.platform !== "win32" && running.pid !== undefined) egress.noteProcessGroup(running.pid);
    running.once("exit", () => egress.release());
    running.once("close", () => egress.release());
    running.once("error", () => { if (running.pid === undefined) egress.release(); });
  };
  try {
    if (spec.refreshStillValid) await spec.refreshStillValid();
    assertStillValid(process.platform === "win32" ? "create" : undefined);
    if (confinement !== "unconfined") assertSrtWinSpawnIntegrity(executable);
    // An unconfined child is a plain host spawn, so a bare name resolves on PATH only, never in a current directory.
    const program = confinement === "unconfined" ? resolveHostProgram(executable, env) : executable;
    const options: SpawnOptions = {
      stdio: targetLaunch?.withStdio(stdio) ?? stdio,
      shell: false,
      windowsHide: true,
      // A wrapped child starts its own process session, so the sandbox profile's refusal to read other processes' arguments and environment (the carried ASRT patch) covers this process group too: Seatbelt only refuses it across sessions.
      ...(egress !== undefined && process.platform !== "win32" ? { detached: true } : {}),
      env: srtWinSpawnEnvironment(program, env),
      // On the relay the program's directory also travels in its request; srt-win itself still starts in it.
      ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
    };
    if (spec.requireProcessGroupReaper) {
      if (confinement !== "linux-bubblewrap" && confinement !== "macos-sandbox") {
        throw new Error(`[confined-child] ${spec.label}: process group launch requires POSIX confinement`);
      }
      child = await spawnGatedManagedProcess(program, args, options, { label: spec.label, onSpawn: noteSpawn, assertStillValid });
    } else {
      const create = () => {
        if (process.platform === "win32" && confinement === "unconfined") {
          assertExtensionStartAllowed(spec.extensionStart ? { start: { ...spec.extensionStart, spend: true } } : {});
        }
        return spawn(program, args, options);
      };
      child = spec.windowsAttempt?.createChild(confinement === "windows-srt" ? "account" : "legacy", create, relayRequest !== undefined) ?? create();
      noteSpawn(child);
      trackManagedChildProcess(child, { label: spec.label, killProcessGroup: egress !== undefined && process.platform !== "win32" });
    }
  } catch (error) {
    egress?.release();
    throw error;
  }
  if (relayRequest === undefined) {
    return { child, confinement, stdin: child.stdin, stdout: child.stdout };
  }
  const exited = new Promise<string>((resolve) => {
    child.once("exit", (code, signal) => resolve(`code=${String(code)} signal=${String(signal)}`));
    child.once("error", (error) => resolve(error.message));
  });
  const attempt = spec.windowsAttempt;
  const relayed = relayStdioOverLoopback({
    stdout: child.stdout!,
    exited,
    request: relayRequest,
    timeoutMs: WINDOWS_RELAY_CONNECT_TIMEOUT_MS,
    ...(attempt ? { writeRequest: (write: () => void) => attempt.writeRelay(() => {
      spec.assertRelayAdmission?.();
      write();
    }, spec.windowsStartSignal) } : {}),
    onFailure: (error) => {
      log.warn(`[${spec.label}] stdio relay not connected, ending the process: ${error.message}`);
      child.kill();
    },
  });
  return { child, confinement, stdin: relayed.stdin, stdout: relayed.stdout };
}

function assertRelayableSpec(spec: ConfinedChildSpec, stdio: StdioOptions): void {
  if (spec.windowsShell !== undefined || spec.windowsCommandLineEnv !== undefined) {
    throw new Error(`[confined-child] ${spec.label}: the stdio relay sets its own Windows shell and command-line environment`);
  }
  const entries = typeof stdio === "string" ? [stdio, stdio] : stdio;
  if (entries[0] !== "pipe" || entries[1] !== "pipe") {
    throw new Error(`[confined-child] ${spec.label}: the stdio relay needs piped stdin and stdout`);
  }
}

// The relay's own launch and the request naming the program. The launch is the reference runtime's, run as Node from `cmd.exe` with only host-owned tokens on the line; the program, its arguments, its environment and its directory go in the request, over the authenticated channel.
// The batch file a bare program name (`npx`) would mean to a Windows shell, when the relay's own lookup — which, without a shell, tries the name with `.com` and `.exe` only, directory by directory — would find no program by it on `PATH`. Asked so that such a name is refused with the reason (batchFileRefusal) rather than reported by the relay as not found. `PATH` is the launch's own, which srt-win's overlay carries into the sandbox.
function batchFileBehindBareName(command: string, env: NodeJS.ProcessEnv): string | undefined {
  if (/[\\/:]/.test(command) || extname(command) !== "") return undefined;
  const pathName = Object.keys(env).find((name) => name.toLowerCase() === "path");
  const dirs = (pathName === undefined ? "" : env[pathName] ?? "").split(";").filter((dir) => dir.trim() !== "");
  const found = (exts: readonly string[]): string | undefined => {
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = join(dir, `${command}${ext}`);
        if (existsSync(candidate)) return candidate;
      }
    }
    return undefined;
  };
  return found([".com", ".exe"]) === undefined ? found([".cmd", ".bat"]) : undefined;
}

function windowsRelayLaunch(spec: ConfinedChildSpec): {
  readonly launch: Pick<ConfinedChildSpec, "label" | "windowsShell" | "windowsCommandLineEnv"> & { command: string; args: string[] };
  readonly request: RelayRequest;
} {
  const env = srtWinTargetEnv(spec.baseEnv, spec.extraEnv ?? {});
  const nodeOptions = Object.keys(env).find((name) => name.toLowerCase() === "node_options");
  const inheritedOptions = nodeOptions === undefined ? "" : env[nodeOptions]!;
  if (nodeOptions !== undefined) delete env[nodeOptions];
  env.NODE_OPTIONS = [...NODE_PRESERVE_SYMLINK_FLAGS, inheritedOptions].filter((part) => part.length > 0).join(" ");
  const request: RelayRequest = {
    command: spec.command,
    args: [...spec.args],
    env,
    ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
  };
  // Refused here, before anything is wrapped or spawned, rather than after the relay is already running with no request it could be sent.
  assertRelayRequest(request);
  const batchFile = batchFileBehindBareName(spec.command, spec.baseEnv);
  if (batchFile !== undefined) throw batchFileRefusal(batchFile);
  return {
    launch: {
      label: spec.label,
      command: process.execPath,
      args: [...NODE_PRESERVE_SYMLINK_FLAGS, resolvePluginChildEntryPath(), CHILD_RELAY_TRANSPORT_ARG],
      windowsShell: "cmd",
      windowsCommandLineEnv: { ELECTRON_RUN_AS_NODE: "1" },
    },
    request,
  };
}

// The substrate ASRT wraps with on this platform. Asked only on the wrapped path; a platform ASRT does not wrap on is an internal contract violation, because `isPluginWorkerConfinementActive` reported a live sandbox there.
function wrapConfinement(label: string): Exclude<SpawnConfinement, "unconfined"> {
  switch (process.platform) {
    case "darwin":
      return "macos-sandbox";
    case "linux":
      return "linux-bubblewrap";
    case "win32":
      return "windows-srt";
    default:
      throw new Error(`[confined-child] ${label}: the sandbox is active on '${process.platform}', which no wrap substrate serves`);
  }
}

// What actually gets spawned: the ASRT-wrapped argv while the sandbox is active, the caller's own command otherwise. The two are one function so the decision is made in one place and `onWrapped` cannot fire on the plain path.
async function resolveSpawnLine(
  spec: ConfinedChildSpec,
): Promise<{
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  confinement: SpawnConfinement;
  relayRequest?: RelayRequest;
  egress?: EgressInvocation;
  targetLaunch?: SandboxTargetLaunch;
}> {
  // Host-owned offline inference uses its own runtime gate. This adapter only handles its confined route.
  assertExtensionStartAllowed(isOfflineOwner(spec) ? { hostOwned: true }
    : { ...(spec.extensionStart ? { start: { ...spec.extensionStart, spend: process.platform !== "win32" || isPluginWorkerConfinementActive() } } : {}) });
  // An offline owner's refusal is enforced by the wrap, so it never runs without one; it follows the offline-service gate, not the extension setting.
  const offline = isOfflineOwner(spec);
  if (offline ? !isOfflineProcessConfinementActive() : !isPluginWorkerConfinementActive()) {
    if (offline) throw new Error(`[confined-child] ${spec.label}: an offline process needs the OS sandbox, which is not active`);
    if (spec.requireWrap) throw new Error(`[confined-child] ${spec.label}: child requires active confinement`);
    return { executable: spec.command, args: [...spec.args], env: { ...spec.baseEnv, ...spec.extraEnv }, confinement: "unconfined" };
  }
  const confinement = wrapConfinement(spec.label);
  // srt-win refuses to start unless the sandbox account can read the attributes of its working directory (it reports that as
  // `mapped_drive_cwd`, exit 16). Inherited, that is the host's `<AVE_HOME>\workspace`, which the owner-only home keeps from it.
  // Refused before the temp directory, the egress lease or the wrap exist.
  if (confinement === "windows-srt" && spec.cwd === undefined) {
    throw new Error(`[confined-child] ${spec.label}: srt-win requires an explicit cwd, one the sandbox account is granted`);
  }
  const relay = spec.windowsStdio === "relay" && confinement === "windows-srt" ? windowsRelayLaunch(spec) : undefined;
  const temp = spec.grantMode === "allow-list" ? ensureSandboxTempPrincipalDir(requireTempPrincipal(spec)) : undefined;
  const launcherEnv = buildLauncherEnvironment();
  const targetLaunch = confinement === "windows-srt" ? undefined
    : prepareSandboxTargetLaunch(spec.command, spec.args, { ...spec.baseEnv, ...spec.extraEnv }, temp?.dir);
  const { cmdline, binShell } = targetLaunch === undefined
    ? buildWindowsConfinedCommandLine(relay?.launch ?? spec)
    : { cmdline: targetLaunch.command, binShell: undefined };
  const egress = openEgressInvocation(spec.egressOwner);
  // The child's floor and its wrap share one Ave home boundary snapshot.
  const boundarySnapshot = createAveHomeBoundarySnapshot();
  let argv: string[];
  try {
    ({ argv } = await runWithSandboxWritePreflight(undefined, () => wrapWorkerCommand(cmdline, {
      filesystem: boundarySnapshot.run(() => buildFilesystemConfinement(spec, temp)),
      boundarySnapshot,
      ...(binShell !== undefined ? { binShell } : {}),
      commandId: egress.token,
      ...(offline ? { denyUnixSockets: true } : {}),
    })));
  } catch (error) {
    egress.release();
    throw error;
  }
  try {
    spec.onWrapped?.();
  } catch (error) {
    egress.release();
    throw error;
  }
  const [executable, ...args] = argv;
  if (executable === undefined) {
    egress.release();
    throw new Error(`[confined-child] ASRT returned an empty argv for ${spec.label}`);
  }
  return {
    executable,
    args,
    env: launcherEnv,
    confinement,
    egress,
    ...(targetLaunch !== undefined ? { targetLaunch } : {}),
    ...(relay !== undefined ? { relayRequest: relay.request } : {}),
  };
}

function isOfflineOwner(spec: ConfinedChildSpec): boolean {
  return spec.egressOwner.network === "offline";
}

function requireTempPrincipal(spec: ConfinedChildSpec): SandboxTempPrincipal {
  if (spec.tempPrincipal === undefined) {
    throw new Error(`[confined-child] ${spec.label}: an allow-list confinement needs the temp principal it belongs to`);
  }
  return spec.tempPrincipal;
}

// The filesystem section of the ASRT command. The deny floor is restated unconditionally in BOTH modes, because a per-command array replaces the shared one rather than extending it.
function buildFilesystemConfinement(spec: ConfinedChildSpec, temp: { dir: string } | undefined): {
  allowRead?: string[];
  allowWrite?: string[];
  denyRead: ReturnType<typeof getDefaultSensitiveReadDenyPaths>;
  denyWrite: ReturnType<typeof getDefaultSensitiveWriteDenyEntries>;
  pinWriteRoots?: boolean;
  floorPierces?: readonly string[];
  denyPluginsRoot?: boolean;
} {
  const floor = {
    denyRead: getDefaultSensitiveReadDenyPaths(),
    denyWrite: getDefaultSensitiveWriteDenyEntries(),
  };
  if (spec.grantMode === "deny-only") {
    if (spec.denyPluginsRoot === true) {
      throw new Error(`[confined-child] ${spec.label}: denyPluginsRoot needs an allow-list confinement to re-allow the child's own directories`);
    }
    // An offline service writes nothing. Without the empty list, macOS and Linux would apply the session's write roots.
    return isOfflineOwner(spec) && process.platform !== "win32" ? { ...floor, allowWrite: [] } : floor;
  }
  if (temp === undefined) throw new Error(`[confined-child] ${spec.label}: an allow-list confinement was built without its temp directory`);
  // The temp directory is granted here for the same reason the deny floor is restated here: no caller should have to remember it, and one that forgot would produce a child whose `os.tmpdir` names a directory it cannot write — a failure with no obvious cause, arriving inside whatever library wanted a temp file. It is the principal's OWN directory, read and write; the shared root above it is read-denied by the floor, with the sandbox HOME root beside it, and ASRT's reads are deny-only, so that deny is what keeps one plugin from reading another's temp files or HOME.
  return {
    allowRead: [temp.dir, ...(spec.allowRead ?? [])],
    allowWrite: [temp.dir, ...(spec.allowWrite ?? [])],
    denyRead: floor.denyRead,
    denyWrite: floor.denyWrite,
    ...(spec.pinWriteRoots === true ? { pinWriteRoots: true } : {}),
    ...(spec.floorPierces !== undefined ? { floorPierces: spec.floorPierces } : {}),
    ...(spec.denyPluginsRoot === true ? { denyPluginsRoot: true } : {}),
  };
}

function buildWindowsConfinedCommandLine(
  spec: Pick<ConfinedChildSpec, "command" | "args" | "label" | "windowsShell" | "windowsCommandLineEnv">,
): { readonly cmdline: string; readonly binShell?: WrapOptions["binShell"] } {
  if (spec.windowsCommandLineEnv !== undefined && spec.windowsShell !== "cmd") {
    throw new Error(`[confined-child] ${spec.label}: windowsCommandLineEnv needs windowsShell "cmd"`);
  }
  if (spec.windowsShell !== "cmd") {
    throw new Error(
      `[confined-child] ${spec.label}: a Windows sandboxed spawn names windowsStdio "relay" or windowsShell "cmd"; `
        + "srt-win's PowerShell launch delivers no stdin, no environment and no exit code",
    );
  }
  return {
    cmdline: buildCmdCommandLine(spec.label, spec.command, spec.args, spec.windowsCommandLineEnv ?? {}),
    binShell: { exe: win32SystemBinary("cmd"), args: ["/d", "/v:off", "/s", "/c"] },
  };
}

// `cmd.exe` limits its command line to 8191 characters; this leaves room for nothing else to be added to it.
const CMD_LINE_LIMIT = 8_000;
const CMD_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Quote every cmd token and disable delayed expansion; refuse quotes, %, CR/LF and NUL rather than attempt unsafe escaping. Double trailing backslashes for the target argument parser. Only host-owned launch tokens reach this line; plugin env and relayed program args travel separately.
function buildCmdCommandLine(
  label: string,
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): string {
  const parts: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!CMD_ENV_NAME_RE.test(name)) {
      throw new Error(`[confined-child] ${label}: '${name}' is not an environment variable name`);
    }
    assertCmdSafe(label, `${name}=${value}`);
    parts.push(`set "${name}=${value}"&&`);
  }
  for (const token of [command, ...args]) {
    assertCmdSafe(label, token);
    parts.push(`"${token.replace(/(\\+)$/, "$1$1")}"`);
  }
  const line = parts.join(" ");
  if (line.length > CMD_LINE_LIMIT) {
    throw new Error(
      `[confined-child] ${label}: the cmd.exe command line is ${line.length} characters, over the ${CMD_LINE_LIMIT} it can carry`,
    );
  }
  return line;
}

function assertCmdSafe(label: string, token: string): void {
  const bad = /["%\r\n\0]/.exec(token);
  if (bad !== null) {
    const what = bad[0] === '"' ? "a double quote" : bad[0] === "%" ? "'%'" : "a control character";
    throw new Error(
      `[confined-child] ${label}: '${token.slice(0, 200)}' contains ${what}, which cmd.exe cannot be given safely; `
        + "move the plugin, or the app, to a path without it",
    );
  }
}
