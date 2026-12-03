import { windowsExtensionJobTransport } from "../../permissions/windows-extension-job.js";
import { getConfiguredHostResources } from "../../main/host-resources.js";
import { openWindowsExtensionAttempt, windowsExtensionKey, type WindowsExtensionAttempt } from "../../permissions/windows-extension-lifecycle.js";
import { startTrustedWindowsExtension, windowsExtensionPlatformCandidate } from "../../permissions/windows-extension-launch.js";
import { MxcProcessCleanupError, MxcProtectedNameLimitationError, type MxcProtectedNameProof } from "../../permissions/mxc-extension-errors.js";
import { withLocalityDecision } from "../../shared/local-path-io.js";
import { bindAveHomeAuthority, bindAveHomeFilesSync } from "../../shared/ave-home-authority.js";
/** Isolated factories preserve the runtime contract (docs/blueprints/plugin-process-isolation.md).
 * Worker confinement is independent of shell confinement: disabled children receive no isolation relaxation; enabled wrapping is mandatory and failure prevents loading. */
import { statSync } from "node:fs";
import { sameFileIdentity, type FileIdentity } from "../../lib/file-identity.js";
import type { Socket } from "node:net";
import { Writable, type Readable } from "node:stream";
import { assertProcessEntryAdmitted, ProcessEntryUnconfinedError, resolveProcessLaunch, type ProcessEntryProvenance, type ProcessLaunch } from "../process-entry.js";
import { assertRetainedLocalCapture } from "../plugin-artifact-store.js";
import { assertLocalExtensionStart, type LocalExtensionStartBinding } from "../plugin-contribution-trust.js";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { createLogger } from "../../lib/logger.js";
import { errorMessage } from "../../shared/error-message.js";
import { isContainerHolderRouteEnabled } from "../../shared/container-platform.js";
import { admitWindowsLookupPaths, windowsObligationsApply } from "../../permissions/admitted-obligation.js";
import { capturePluginStderr } from "./plugin-stderr.js";
import { sandboxTargetSetupFailed } from "../../permissions/launcher-environment.js";
import {
  NODE_PRESERVE_SYMLINK_FLAGS,
  resolvePluginChildEntryPath,
  spawnConfinedChild,
  srtWinTargetEnv,
  type SpawnConfinement,
} from "../../permissions/confined-child.js";
import {
  markPluginChildConfined,
  unmarkPluginChildConfined,
} from "../../permissions/sandbox-capability.js";
import { createSandboxProcessHome } from "../../permissions/sandbox-process-home.js";
import {
  cleanupAsrtSandboxAfterCommand,
  isPluginWorkerConfinementActive,
  isWindowsExtensionAccountConfinementActive,
  assertExtensionStartAllowed,
  outermostContainingRoots,
  pluginGrantPathsBeyondOwnRoots,
  appOwnedSandboxPrivateRoots,
  aveHomeReadBoundaryCovering,
  protectedReadDenyCovering,
  registerWorkerUnixSocketDir,
  unregisterWorkerUnixSocketDir,
  userDenyInsidePierceNotices,
} from "../../permissions/asrt-sandbox.js";
import { extensionStartIdentity, getTrustedWindowsRetry, pluginChildStartKey, type ExtensionStartAuthority } from "../../permissions/extension-start-consent.js";
import { assertWindowsPluginGrantRequests, holdWindowsFilesystemGrant, type HeldWindowsGrant } from "../../permissions/windows-acl-grant-holder.js";
import { assertWriteGrantsOutsideConfinementState, ConfinementStateWriteGrantError, declaredConfinementStatePaths } from "../../permissions/confinement-state-paths.js";
import {
  resolvePluginSocketDir,
  writeGrantsReachingHostStorage,
} from "../plugin-storage-layout.js";
import { buildSafeChildEnv } from "../../tools/safe-env.js";
import { terminateChildProcess } from "../../tools/terminate-child-process.js";
import { terminateManagedProcessGroup } from "../../main/managed-child-processes.js";
import {
  isPathAllowed,
  sanitizeAllowedDirectories,
} from "../../permissions/allowed-directories.js";
import { readPermissionSettings } from "../../permissions/permission-settings-store.js";
import {
  canonicalizePathForMatch,
  caseFoldForMatch,
  foldCanonicalPathSeparators,
  isSensitivePath,
} from "../../permissions/sensitive-paths.js";
import { assertAveHomeRuntimeBoundary, AVE_HOME_RUNTIME_DIRECTORY, aveHome } from "../../shared/ave-home.js";
import { isPathWithin } from "../plugin-storage-containment.js";
import { declaredHostDirectoryFloorPierces, HOST_DIRECTORY_CATALOG, hostDirectoryFloorPierces } from "../sandbox-authority.js";
import type {
  PluginManifest,
  PluginRuntimeContext,
  RuntimePlugin,
  RuntimePluginFactory,
} from "../types.js";
import type { PluginSandboxDeclaration, PluginSandboxGrant } from "../public-contract.js";
import type { DelegatedWorkerConfinement } from "./host-api-dispatcher.js";
import {
  HOST_PROTOCOL_VERSION,
  IncompatibleHostProtocolError,
  type HostProtocolVersion,
} from "./host-api-wire.js";
import { PluginChildTerminationUnverifiedError, terminationUnverified, type ChildLink } from "./plugin-child-transport.js";
import {
  CHILD_LOOPBACK_TRANSPORT_ARG,
  CHILD_PRIVATE_STDIO_TRANSPORT_ARG,
  connectToAnnouncedChild,
  encodeChildEnv,
} from "./child-loopback-link.js";
import { pacePluginChildInput, PLUGIN_CHILD_INPUT_FD } from "./plugin-child-credit.js";
import {
  createBoundHostApiDispatchTable,
  type DispatchableHostApi,
} from "./bound-host-api-table.js";
import { openPluginProtocolSession } from "./plugin-protocol-session.js";
import { prepareMxcPluginChildLaunch } from "./mxc-plugin-child-launch.js";
import { isMxcExtensionBackendSelected } from "../../sandbox/wrap-bundled-command.js";
import { attachMxcPluginChild, spawnMxcPluginChild, type MxcPluginChild, type MxcPluginChildLaunch } from "./mxc-plugin-child.js";
import { nativePluginChildFactoryBudgetMs, nativePluginChildStopBudgetMs, TOOL_TIMEOUT_POLICY, windowsSrtPluginChildFactoryBudgetMs } from "../../shared/tool-timeout-policy.js";
import { MxcProcessContractError } from "../../permissions/mxc-extension-errors.js";
import { assertConfiguredLauncherEnvironment } from "../../permissions/launcher-environment.js";
import { resolvePosixHolderLaunch } from "../../sandbox/wrap-bundled-command.js";

const log = createLogger("out-of-process-plugin");

// Name, against a confined plugin, each user read deny that withholds part of one of its host pierces: once per plugin and session.
function logUserDeniesInsidePierces(pluginId: string, pierces: readonly string[]): void {
  for (const notice of userDenyInsidePierceNotices(pierces, `plugin:${pluginId}`)) log.warn(`[${pluginId}] ${notice}`);
}

/** Host-directory rows grant only literal host-selected reads; user-chosen keys may add read/write only within canonical approved ceilings.
 * Subtract each host row canonically so symlinks cannot turn read grants into write grants; link swaps after derivation remain a check/use residual. */
type PluginEnvelopeGrant = PluginSandboxGrant;

/** What the derivation needs that it cannot read for itself. `configValue` is `hostApi.config.get`, taken from the incarnation rather than re-read from settings: `config.get` is the
 * merge of schema defaults, manifest config and the user's saved value, and a second reader assembled here would answer a different question from the one the plugin's own code asks. */
export interface PluginChildEnvelopeInputs {
  readonly pluginId: string;
  readonly sandbox?: PluginSandboxDeclaration;
  /** The plugin's immutable runtime root; the child reads its code from here. */
  readonly pluginRoot: string;
  /** `~/.ave/plugins/<id>/data`. */
  readonly pluginDataDir: string;
  readonly configValue: (key: string) => unknown;
  readonly onUserChosenDirectory?: (grant: ChosenSandboxGrant) => void;
}

export type SandboxGrantAccess = "read" | "write";

/** A user-chosen directory as the envelope grants it. */
export interface ChosenSandboxGrant {
  readonly path: string;
  readonly access: SandboxGrantAccess;
}

/** Refuse a widening, and say which grant asked for what. An `Error` subtype rather than a boundary error: this runs on the SPAWN path, so a refusal here fails the plugin's construction; there is no
 * child yet to answer, and a plugin whose declared envelope cannot be honoured must not load with a quietly smaller one. The subtype lets the Doctor avoid reinstalling the same manifest after this refusal. */
export class PluginSandboxGrantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginSandboxGrantError";
  }
}

function rejectEnvelopeGrant(pluginId: string, configKey: string, detail: string): never {
  throw new PluginSandboxGrantError(
    `[out-of-process-plugin] ${pluginId}: cannot widen the child's envelope for `
      + `config key '${configKey}': ${detail}`,
  );
}

/** The directories one `hostDirectory` row grants READ on: the row's catalog `grants`, each joined onto the home (the runtime row
 * grants its children, never the boundary itself). The subtraction that keeps a config value from naming a catalog directory uses
 * the row's whole `segments` directory, which contains every grant. */
function hostGrantDirectories(
  grant: Extract<PluginEnvelopeGrant, { kind: "hostDirectory" }>,
): string[] {
  const name = grant.segments.length === 1 ? grant.segments[0] : undefined;
  const catalog = name && Object.hasOwn(HOST_DIRECTORY_CATALOG, name)
    ? HOST_DIRECTORY_CATALOG[name as keyof typeof HOST_DIRECTORY_CATALOG]
    : undefined;
  if (!catalog) throw new PluginSandboxGrantError("host directory is outside the closed catalog");
  const directories = catalog.grants.map((segments) => join(aveHome(), ...segments));
  if (directories.some((directory) => isSensitivePath(directory, "read")) && !catalog.piercesDenyFloor) {
    throw new PluginSandboxGrantError("host directory cannot pierce the sensitive deny floor");
  }
  return directories;
}

/** Subtract bundle, storage, and host-read roots from the entire write ceiling, including user approvals; these exclusions do not change read policy. */
function ceilingSubtractions(
  inputs: PluginChildEnvelopeInputs,
): readonly { readonly root: string; readonly detail: string }[] {
  return [
    {
      // Exclude the actual install parent, not only the current bundle, to protect sibling bundles and data.
      // Keep this separate from the home exclusion because injected or relocated install paths may differ.
      root: resolvePath(inputs.pluginRoot, ".."),
      detail:
        "resolves inside the directory that holds every installed plugin's bundle, which "
        + "carries the modules the next load imports into the main process and the bytes "
        + "each install receipt is taken over",
    },
    {
      // `~/.ave` — the host's own storage namespace. The parts of it that are
      // secret are already refused by the sensitive-path gate in
      // {@link resolveUserChosenDirectory}, and this entry is what covers the
      // parts that are merely host-owned: session transcripts, the routine
      // store, the audit log, and any directory a later host feature adds
      // under the home without anyone editing this list.
      //
      // It is NOT what keeps a `hostDirectory` grant out of the write list.
      // Every row does join onto `aveHome()`, so in a home whose entries are
      // all real directories this entry happens to cover them — but that is a
      // fact about one filesystem, not about the shapes, and the entries below
      // are what actually carry the exclusion.
      root: aveHome(),
      detail: "resolves inside the host's own storage namespace",
    },
    {
      // This plugin's OWN bundle root, named separately from the install root above even though the shipped layout puts it inside. The row above is `resolvePath(pluginRoot, "..")`; a LEXICAL parent, which is the right way to name the
      // install root and the wrong way to name a bundle that is a symlink out of it, because the caller canonicalises what it is handed. Naming the bundle root itself is what makes the two agree when the install directory is a link.
      root: inputs.pluginRoot,
      detail: "resolves inside the plugin's own bundle root",
    },
    // Every directory the closed host catalog resolves to; the whole catalog, not this plugin's alone, because what is being excluded is the class "somewhere the host handed a plugin child READ" and a value that names a neighbour's granted directory raises the same question as one that names its own. The entries are enumerated rather than covered by the `aveHome()`
    // entry above: a row is a LEXICAL join onto the home, the caller compares in canonical form, and a granted directory that is itself a symlink out of the home therefore has a canonical form the home entry does not contain. Moving a multi-gigabyte interpreter tree to another volume and linking it back is the ordinary reason for that to be true on a real machine.
    // Each row's granted directories too, not only the row's own: a grant is a child of the row (runtime/python-envs), and a child that
    // is itself a link out of the home has a canonical form that the row's canonical form does not contain.
    ...Object.values(HOST_DIRECTORY_CATALOG).flatMap((row) => [row.segments, ...row.grants]).map((segments) => ({
      root: join(aveHome(), ...segments),
      detail: "resolves inside a host-owned catalog directory",
    })),
  ];
}

/** Admit own data first, then reject canonical subtractions before consulting canonical user-approved roots; never add cwd or home defaults.
 * Resolve symlinks through the nearest existing ancestor, preserve the caller's spelling for delegation, and return pluginDataDir for its descendants.
 * Unset keys add no grant; invalid set values throw, and excluded paths must never prompt users to approve an impossible grant. */
function resolveUserChosenDirectory(
  inputs: PluginChildEnvelopeInputs,
  grant: Extract<PluginEnvelopeGrant, { kind: "userChosenDirectory" }>,
  access: SandboxGrantAccess,
): string | undefined {
  const raw = inputs.configValue(grant.configKey);
  // `""` is the default several plugin config schemas ship for an unset string key, and `resolve("")` is the host's cwd; a value that would silently grant something nobody chose.
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") {
    rejectEnvelopeGrant(inputs.pluginId, grant.configKey, `expected a string, got ${typeof raw}`);
  }
  if (!isAbsolute(raw)) {
    // Relative and tilde paths have no host-known base; refuse them before loading rather than guess or silently shrink the envelope.
    // The user must choose an approved absolute directory or clear the setting.
    rejectEnvelopeGrant(
      inputs.pluginId,
      grant.configKey,
      `'${raw}' is not an absolute path — the host cannot resolve a relative value, because `
        + `the directory it would be relative to is the plugin's to choose; `
        + `enter an approved absolute directory for '${grant.configKey}', or clear the setting`,
    );
  }
  return withLocalityDecision(() => {
    const target = resolvePath(raw);
    const folded = caseFoldForMatch(canonicalizePathForMatch(target));
    // The read half of this grant re-allows inside the deny floor exactly as a `hostDirectory` grant does, and unlike a `hostDirectory` grant the value is reachable by anything that can write the plugin's config.
    // Without this the user approving `~/.ave` as a workspace root; which the approval flow permits, since `~/.ave` is not itself a sensitive path; would let a config value point the grant at `~/.ave/secrets` and re-open it.
    const sensitive = isSensitivePath(target);
    if (sensitive) {
      rejectEnvelopeGrant(
        inputs.pluginId,
        grant.configKey,
        `'${target}' matches the sensitive-path rule '${sensitive}'`,
      );
    }
    // The host guard above pins only the per-platform DEFAULT user data locations. The sandbox floor denies the exact one the host runs with (`--user-data-dir`, XDG_CONFIG_HOME) and
    // any trusted custom deny, and a grant under either would re-open it: the read half everywhere, the write half too on Linux, where bubblewrap binds the root over the deny's mask.
    // The Ave home is read-denied as a whole outside its re-allowed children, and a grant there would re-open it the same way.
    // The confined processes' private roots are on the floor too, wherever they live: every other process's HOME and temp, and the container runtime root outside the Ave home.
    const floorDeny = protectedReadDenyCovering(target) ?? aveHomeReadBoundaryCovering(target)
      ?? protectedReadDenyCovering(target, appOwnedSandboxPrivateRoots());
    if (floorDeny !== undefined) {
      rejectEnvelopeGrant(
        inputs.pluginId,
        grant.configKey,
        `'${target}' lies under the sandbox read-deny floor entry '${floorDeny}'`,
      );
    }
    const ownWritableRoot = caseFoldForMatch(canonicalizePathForMatch(inputs.pluginDataDir));
    // Inside the plugin's own data directory: the grant adds nothing, so it is answered with the data directory itself rather than with the spelling the config holds. That spelling; `…\DATA\work`, an 8.3 `IKCHA~1` form; was decided "inside" by this folded comparison and then carried into the envelope
    // verbatim, where a case-sensitive containment check took it for an independent root; on Windows a grant on a root below `data\` is a grant on whatever the plugin later swaps in there (decision 66). It also keeps the spawn from creating a directory under `data\` along a path the plugin controls.
    if (isPathAllowed(folded, { directories: [ownWritableRoot] })) return inputs.pluginDataDir;
    for (const excluded of ceilingSubtractions(inputs)) {
      const root = caseFoldForMatch(canonicalizePathForMatch(excluded.root));
      if (!isPathAllowed(folded, { directories: [root] })) continue;
      rejectEnvelopeGrant(
        inputs.pluginId,
        grant.configKey,
        `'${target}' ${excluded.detail} — no approval can open it to write`,
      );
    }
    const approved = sanitizeAllowedDirectories(
      readPermissionSettings().permissions.additionalDirectories,
    );
    if (!isPathAllowed(folded, { directories: approved })) {
      rejectEnvelopeGrant(
        inputs.pluginId,
        grant.configKey,
        `'${target}' resolves outside the plugin's own data directory and no workspace root `
          + `the user approved covers it — approve the directory in the host first`,
      );
    }
    // A write is refused before a backend is chosen and before the launch creates the directory; a read stays on the read floor above.
    if (access === "write") {
      try { assertWriteGrantsOutsideConfinementState([target], declaredConfinementStatePaths()); }
      catch (error) {
        if (error instanceof ConfinementStateWriteGrantError) rejectEnvelopeGrant(inputs.pluginId, grant.configKey, error.message);
        throw error;
      }
    }
    return target;
  });
}

/** Bind a running grant to the path and filesystem object granted at spawn. */
export function capturePluginSandboxGrant({ path, access }: ChosenSandboxGrant): {
  path: string;
  access: SandboxGrantAccess;
  canonicalPath: string;
  identity?: FileIdentity;
} {
  if (windowsObligationsApply()) {
    const admitted = admitWindowsLookupPaths([path], "preview").get(path);
    if (admitted === undefined) throw new Error("Plugin filesystem grant cannot be admitted");
    const { identity } = admitted;
    return {
      path,
      access,
      canonicalPath: caseFoldForMatch(foldCanonicalPathSeparators(admitted.target)),
      ...(identity === null ? {} : { identity: { dev: BigInt(identity.volumeSerial), ino: BigInt(identity.fileId) } }),
    };
  }
  const canonicalPath = caseFoldForMatch(canonicalizePathForMatch(path));
  const entry = statSync(path, { bigint: true, throwIfNoEntry: false });
  return {
    path,
    access,
    canonicalPath,
    ...(entry ? { identity: { dev: entry.dev, ino: entry.ino } } : {}),
  };
}

/** Recheck the original kernel grant and the current approved roots. */
export function isPluginSandboxGrantCovered(
  grant: ReturnType<typeof capturePluginSandboxGrant>,
  pluginRoot: string,
  pluginDataDir: string,
): boolean {
  try {
    const current = capturePluginSandboxGrant(grant);
    if (current.canonicalPath !== grant.canonicalPath) return false;
    if (grant.identity && (!current.identity || !sameFileIdentity(current.identity, grant.identity))) return false;
    if (!grant.identity && current.identity) grant.identity = current.identity;
    return resolveUserChosenDirectory({
      pluginId: "sandbox-grant",
      pluginRoot,
      pluginDataDir,
      configValue: () => grant.path,
    }, { kind: "userChosenDirectory", configKey: "directory", why: "approved directory" }, grant.access) !== undefined;
  } catch {
    return false;
  }
}

/** Derive spawn and delegation grants from one per-incarnation snapshot; later settings changes cannot alter a running kernel jail.
 * Canonicalize chosen paths against approvals; spawn must materialize every root so the enforced envelope cannot silently shrink. */
export function derivePluginChildEnvelope(
  inputs: PluginChildEnvelopeInputs,
): DelegatedWorkerConfinement {
  // The socket directory is in the BASE envelope rather than in a per-plugin grant row, and that is deliberate. It grants no reach: the directory is inside the plugin's own storage namespace, which `pluginDataDir` already sits in, so a plugin that could
  // write one could always write the other. What it does is make the ONE place a plugin may bind a Unix socket exist for every confined child, so the spawn can register that place with ASRT unconditionally instead of only for the plugins someone remembered.
  const socketDir = resolvePluginSocketDir(inputs.pluginDataDir);
  // No worker root: a delegated worker talks to its plugin over stdio (host protocol 5), so the child needs neither the
  // worker state directory nor the retired run/ directory, and holds no Unix-socket allow for either.
  const read = [inputs.pluginRoot, inputs.pluginDataDir, socketDir];
  const write = [inputs.pluginDataDir, socketDir];
  const grants: Array<{ grant: PluginEnvelopeGrant; access: "read" | "write" }> = [
    ...(inputs.sandbox?.read ?? []).map((grant) => ({ grant, access: "read" as const })),
    ...(inputs.sandbox?.write ?? []).map((grant) => ({ grant, access: "write" as const })),
  ];
  withLocalityDecision(() => {
    for (const { grant, access } of grants) {
      if (grant.kind === "hostDirectory") {
        const directories = hostGrantDirectories(grant);
        read.push(...directories);
        // Logged, not merely declared: a child running with more reach than the base envelope is an operational fact, and `why`
        // is the reviewed reason it holds; which is worth having in the log of the run rather than only in the diff that added it.
        log.info(`[${inputs.pluginId}] envelope widened: read ${directories.join(", ")} — ${grant.why}`);
        continue;
      }
      const chosen = resolveUserChosenDirectory(inputs, grant, access);
      if (chosen === undefined) continue;
      // Folded into the base envelope: nothing to add, nothing to register.
      if (chosen === inputs.pluginDataDir) continue;
      inputs.onUserChosenDirectory?.({ path: chosen, access });
      // Read as well as write: the plugin has to list and re-open what it wrote. This is also the only thing that keeps `read` a
      // superset of `write`; `DelegatedWorkerConfinement` documents that relation as maintained here rather than enforced anywhere.
      read.push(chosen);
      if (access === "write") write.push(chosen);
      log.info(
        `[${inputs.pluginId}] envelope widened: ${access} ${chosen} `
          + `(config '${grant.configKey}') — ${grant.why}`,
      );
    }
  });
  // The host-only storage directory beside `pluginDataDir` is in no child's write envelope (plugin-storage-layout.ts). Nothing above can produce
  // such a grant today; a chosen directory under the plugins root is refused unless it is inside the data directory; and this keeps it that way.
  const reaching = writeGrantsReachingHostStorage(inputs.pluginDataDir, write);
  if (reaching.length > 0) {
    throw new Error(
      `[${inputs.pluginId}] refusing a write grant that reaches the host-only storage directory: ${reaching.join(", ")}`,
    );
  }
  return { read: [...new Set(read)], write: [...new Set(write)] };
}

/** What a confined child needs to exist. */
export interface ConfinedPluginChildSpec {
  readonly pluginId: string;
  /** Every root the child may reach, as {@link derivePluginChildEnvelope} produced it. Carried as ONE value rather than as the two directories it used to be spelled out as, so the ASRT wrap below and the delegated-worker check in `host-api-dispatcher.ts` are looking at the
   * same object rather than at two derivations of it. `envelope.write` is what this spawn GRANTS for writing, not the whole set the child can write: see the spawn's own filesystem note below, and axis 6 of the admission record in the history of `out-of-process-plugins.ts`. */
  readonly envelope: DelegatedWorkerConfinement;
  readonly assertStillValid?: () => void;
  readonly windowsAttempt?: WindowsExtensionAttempt;
  /**
   * Where this child may bind a Unix-domain socket, as
   * {@link resolvePluginSocketDir} derived it from the plugin's data directory.
   *
   * Passed rather than recomputed here. It is already inside
   * {@link envelope}, but as one entry among several with nothing marking which
   * — and the registration below has to name exactly one directory, so reading
   * it back out of the list would mean guessing.
   */
  readonly socketDir: string;
  /** What the wrap runs: see {@link ConfinedPluginLaunch}. */
  readonly launch: ConfinedPluginLaunch;
  /** This start as its factory identified it, with the consent for it when nothing confines it; spent at the spawn. */
  readonly extensionStart?: { readonly identity: string; readonly authority: ExtensionStartAuthority | undefined };
}

/** The two ways a plugin child is produced (docs/design/plugin-hostapi-protocol.md §2.1). - `entry`: the host's reference runtime, `childEntryPath`, run by the Electron binary as Node.
 * Injected so a test can serve a stand-in. - `process`: the plugin's own executable, as {@link ProcessLaunch} resolved it; `env` holds the declared pairs and then the host-owned pair. */
type ConfinedPluginLaunch =
  | { readonly kind: "entry"; readonly childEntryPath: string }
  | ({ readonly kind: "process" } & ProcessLaunch);

/** A spawned, confined child. A {@link ChildLink} plus what the factory's owner needs about the process: its pid and its exit. The protocol session
 * never touches a `ChildProcess`, so the protocol can be exercised over in-memory paired streams while the confinement is exercised against a real process. */
export interface ConfinedPluginChild {
  readonly link: ChildLink;
  /** The spawned wrapper's pid, or `undefined` when the spawn produced none. */
  readonly pid: number | undefined;
  /** The wrap the spawn actually applied, passed through from {@link spawnConfinedChild}. */
  readonly confinement: SpawnConfinement;
  readonly waitForExit?: () => Promise<void>;
}

/** What {@link OutOfProcessPluginSpec.observeChild} is handed: the production child, observable and nothing more. It can read the child's stdout bytes beside the transport, read the wrapper's pid, observe the exit and end
 * the child's stdin; which is how a crashed host looks to the child. It cannot supply, replace or re-spawn the child, see the envelope, the spawn spec, the table or the registration, write a frame or terminate anything. */
export interface ObservedPluginChild {
  readonly pid: number | undefined;
  onStdout(listener: (chunk: Buffer) => void): void;
  endInput(): void;
  /** Settles with the reason the child's link reported it gone. */
  readonly exited: Promise<string>;
}

/** The sandboxed Windows launch of the reference runtime: Node's symlink- preserving flags, the child entry, the loopback transport, and the child's environment as one argument. The flags are {@link NODE_PRESERVE_SYMLINK_FLAGS}, which says
 * why. For the child the trade is narrow: the entry path is already the host's real path (decision 33), and the host's integrity and path checks run on its side. The environment is {@link srtWinTargetEnv}'s, which says what stays srt-win's. */
function windowsLoopbackLaunchLine(
  args: readonly string[],
  baseEnv: NodeJS.ProcessEnv,
  extraEnv: Readonly<Record<string, string>>,
): {
  readonly args: string[];
  readonly windowsShell: "cmd";
  readonly windowsCommandLineEnv: Readonly<Record<string, string>>;
} {
  return {
    args: [
      ...NODE_PRESERVE_SYMLINK_FLAGS,
      ...args,
      CHILD_LOOPBACK_TRANSPORT_ARG,
      encodeChildEnv(srtWinTargetEnv(baseEnv, extraEnv)),
    ],
    windowsShell: "cmd",
    windowsCommandLineEnv: { ELECTRON_RUN_AS_NODE: "1" },
  };
}

/** On holder platforms, the legacy spawn cannot supply process-kind confinement. */
function processLaunchRefusedOnThisPlatform(): boolean {
  return isContainerHolderRouteEnabled(process.platform);
}

/** Writes include the envelope, private home, principal temp, and runtime device defaults; protect bundle roots while permitting own data.
 * Read re-allows require a covering install-root deny on macOS/Linux; an unresolved symlinked sibling remains a residual.
 * Windows holds permitted envelope ACL grants for the child lifetime and refuses reach into other plugin-owned roots; use authenticated loopback transport and preserved symlink imports.
 * Release grants on every exit and stop the child if its holder dies; launch failures must clean up.
 * Windows confines host filesystem and network access without process isolation or isolation between plugins sharing the sandbox account. */
export async function spawnConfinedPluginChild(
  spec: ConfinedPluginChildSpec,
): Promise<ConfinedPluginChild> {
  // A spawn its factory did not identify presents no start, so no consent passes for it.
  const extensionStart = spec.extensionStart === undefined ? undefined : { key: pluginChildStartKey(spec.pluginId), ...spec.extensionStart };
  assertExtensionStartAllowed(extensionStart ? { start: extensionStart } : {});
  const { launch } = spec;
  const processLaunch = launch.kind === "process";
  if (processLaunch && processLaunchRefusedOnThisPlatform()) throw new ProcessEntryUnconfinedError();
  spec.assertStillValid?.();
  const usesWindowsGrant = process.platform === "win32" && isPluginWorkerConfinementActive();
  if (usesWindowsGrant) {
    assertWindowsPluginGrantRequests(spec.envelope.read, spec.envelope.write);
  }
  const admitStart = bindAveHomeAuthority();
  admitStart();
  const sandboxHome = createSandboxProcessHome();
  const socketDir = spec.socketDir;
  let socketDirRegistered = false;
  const socketHolder = {};
  let wrapped = false;
  let windowsGrant: HeldWindowsGrant | undefined;
  let observesWindowsChildClose = false;
  const releaseSandboxState = (): void => {
    // Reviewer no-leak: the confined marker must not outlive the child. Runs unconditionally (idempotent) so a spawn that failed AFTER onWrapped and a normal exit both clear it.
    unmarkPluginChildConfined(spec.pluginId);
    // The Windows grant is the child's own reach; it must not outlive the child on any path; exit,
    // close, a spawn that produced no process, or a failure before the spawn. `release` is idempotent.
    windowsGrant?.release();
    if (socketDirRegistered) {
      socketDirRegistered = false;
      // The ALLOW is a SHARED-config entry, so it outlives the child that needed it and would accumulate one
      // `(subpath <dir>)` per plugin ever loaded. Removed on the same unconditional path the confined marker is.
      void unregisterWorkerUnixSocketDir(socketDir, socketHolder);
    }
    if (wrapped) {
      wrapped = false;
      void cleanupAsrtSandboxAfterCommand();
    }
    sandboxHome.cleanup();
  };
  try {
    // Materialize both read and write roots before wrapping; missing roots may be silently omitted by native backends.
    // Keep creation inside cleanup handling so refusal cannot leak the private home; creation failure prevents plugin loading.
    // Only boot creates the runtime boundary: a recursive mkdir of a runtime child must not recreate a moved one unprotected.
    const runtimeBoundary = join(aveHome(), AVE_HOME_RUNTIME_DIRECTORY);
    if ([...spec.envelope.read, ...spec.envelope.write].some((directory) => isPathWithin(runtimeBoundary, directory))) {
      assertAveHomeRuntimeBoundary();
    }
    for (const directory of [...spec.envelope.read, ...spec.envelope.write]) {
      bindAveHomeFilesSync(directory).mkdir(directory, { recursive: true, mode: 0o700 });
    }
    // Register Unix-socket directories before wrapping because profiles read shared configuration at generation time.
    // Use the directory, not the socket file, for every confined child within its own namespace.
    if (process.platform !== "win32" && isPluginWorkerConfinementActive()) {
      await registerWorkerUnixSocketDir(socketDir, socketHolder);
      socketDirRegistered = true;
    }
    // Windows: the wrap takes denies only, so the child's own directories are granted to the shared `srt-sandbox` account for exactly the child's lifetime, against a holder the host owns; the model a delegated worker already uses (`worker-spawn.ts`). Without it the child reaches only
    // what the directories' existing ACLs admit, which under the default `<AVE_HOME>` in the user profile is nothing: not its entry, not its data. The grant is held to the plugin's own roots, because Windows has no `denyPluginsRoot` to stop an inheriting grant from covering a neighbour.
    if (usesWindowsGrant) {
      // Each grant names the outermost envelope root only: `srt-win` stamps the ACE on what a path resolves to, and a root nested in another; `data/` under a runtime root that holds it, one chosen directory inside another; is a path the
      // inheriting grant on the outer root already covers, and naming it again would hand `srt-win` a spelling to resolve (`outermostContainingRoots`, decision 66). A chosen directory inside `data/` never gets here: derivation folds it into `data/`.
      const { allowRead, allowWrite } = withLocalityDecision(() => {
        const allowRead = [...outermostContainingRoots(spec.envelope.read, spec.envelope.read), sandboxHome.path];
        const allowWrite = [...outermostContainingRoots(spec.envelope.write, spec.envelope.write), sandboxHome.path];
        const beyond = [
          ...pluginGrantPathsBeyondOwnRoots(spec.pluginId, [...allowRead, ...allowWrite]),
          // An ACL grant inherits: a write grant on the plugin root would cover the host-only storage directory beside the data
          // directory. The spec carries `socketDir`, a sibling of `data/`, so the storage directory derived beside it is the same one.
          ...writeGrantsReachingHostStorage(spec.socketDir, allowWrite),
        ];
        if (beyond.length > 0) {
          throw new Error(
            `[out-of-process-plugin] ${spec.pluginId}: refusing a Windows grant beyond the plugin's own roots: `
              + `${[...new Set(beyond)].join(", ")}`,
          );
        }
        return { allowRead, allowWrite };
      });
      windowsGrant = await holdWindowsFilesystemGrant({
        label: `plugin-child:${spec.pluginId}:asrt-win-acl`,
        allowRead,
        allowWrite,
        // Check again at the head of the grant queue, before the holder or ACL changes.
        assertStillValid: () => {
          spec.assertStillValid?.();
          admitStart();
        },
        sandboxHome: sandboxHome.path,
      });
      // The deadline may also pass during the turn; a refusal here releases the grant.
      spec.assertStillValid?.();
    }
    const grant = windowsGrant;
    const command = processLaunch ? launch.command : process.execPath;
    const args = processLaunch ? launch.args : [launch.childEntryPath];
    const baseEnv = buildSafeChildEnv(processLaunch ? undefined : { ELECTRON_RUN_AS_NODE: "1" });
    // Process entries require POSIX confinement, which delivers this environment through fd 4.
    const extraEnv = { ...(processLaunch ? launch.env : undefined), ...sandboxHome.env };
    // Windows, wrapped: srt-win relays no stdin, delivers none of this spawn's environment, and PowerShell does not wait for `electron.exe`; so the child is launched through `cmd.exe`, told its environment in
    // an argument, and spoken to over an authenticated loopback connection instead of its pipes (`child-loopback-link.ts`).
    const windowsLoopback = !processLaunch && process.platform === "win32" && isPluginWorkerConfinementActive();
    const referenceStdio = !processLaunch && !windowsLoopback;
    const launchLine = windowsLoopback
      ? windowsLoopbackLaunchLine(args, baseEnv, extraEnv)
      : { args: referenceStdio ? [...args, CHILD_PRIVATE_STDIO_TRANSPORT_ARG] : args };
    const floorPierces = spec.envelope.read.filter((path) => hostDirectoryFloorPierces().includes(path));
    const { child, confinement } = await spawnConfinedChild({
      command,
      ...launchLine,
      label: `plugin-child:${spec.pluginId}`,
      ...(extensionStart ? { extensionStart } : {}),
      egressOwner: { kind: "worker", role: "plugin-child", pluginId: spec.pluginId },
      grantMode: process.platform === "win32" ? "deny-only" : "allow-list",
      requireWrap: processLaunch,
      requireProcessGroupReaper: processLaunch,
      // The plugin's own temp directory, shared with its workers and bundled hooks and with no other principal.
      tempPrincipal: { kind: "plugin", id: spec.pluginId },
      allowRead: [...spec.envelope.read, sandboxHome.path],
      allowWrite: [...spec.envelope.write, sandboxHome.path],
      // A grant is held exactly when this spawn is srt-wrapped; srt-win starts only in a directory the sandbox account is granted, and the host's own cwd is not one.
      ...(grant !== undefined ? { cwd: sandboxHome.path } : {}),
      // Every other plugin's code and data: the floor does not cover the plugins root, so this spawn does wherever a deny can re-allow.
      ...(process.platform === "win32" ? {} : { denyPluginsRoot: true }),
      // The envelope names a floor-piercing host directory only when the plugin's reviewed declaration asked for it.
      floorPierces,
      // The data root above all: the host keeps resolving it, so a child that could swap it for a link would steer the next storage handle or spawn.
      pinWriteRoots: true,
      baseEnv,
      extraEnv,
      // The reference runtime's fd 0 is inert. Its owner reads fd 3 or the authenticated socket.
      stdio: referenceStdio ? ["ignore", "pipe", "pipe", "pipe"] : [windowsLoopback ? "ignore" : "pipe", "pipe", "pipe"],
      onWrapped: () => {
        wrapped = true;
        // Only a wrapped child has the deny withheld; an unwrapped one reads nothing through the pierce rules.
        logUserDeniesInsidePierces(spec.pluginId, floorPierces);
        // Reviewer signal (sandbox-capability registry): tools owned by this plugin now execute in a genuinely ASRT-confined child, so
        // resolveReviewerSandboxCapability may report the real capability for them. Set ONLY on the wrapped path; an unwrapped spawn never marks.
        markPluginChildConfined(spec.pluginId);
      },
      assertStillValid: (phase, confinement) => {
        spec.assertStillValid?.();
        grant?.assertAlive();
        admitStart();
        if (phase === "create") spec.windowsAttempt?.assertCreate(confinement === "windows-srt" ? "account" : "legacy");
      },
    });
    const { windowsAttempt } = spec;
    if (windowsAttempt) {
      windowsAttempt.live();
      child.once("close", () => { windowsAttempt.closing(); windowsAttempt.settle("verified"); });
      child.once("error", () => { if (child.pid === undefined) windowsAttempt.settle("not-created"); });
      observesWindowsChildClose = true;
    }
    if (processLaunch && confinement !== "macos-sandbox" && confinement !== "linux-bubblewrap") {
      child.kill("SIGKILL");
      throw new ProcessEntryUnconfinedError();
    }
    const pipe = referenceStdio ? child.stdio[PLUGIN_CHILD_INPUT_FD] : child.stdin;
    if (!child.stdout || (!windowsLoopback && !(pipe instanceof Writable))) {
      child.kill("SIGKILL");
      throw new Error(`[out-of-process-plugin] ${spec.pluginId}: child has no pipes`);
    }
    // Diagnostics only. The child rebinds everything except the framer to stderr precisely so a stray plugin `console.log` lands here instead of corrupting the protocol.
    if (child.stderr) capturePluginStderr(child.stderr, spec.pluginId, processLaunch ? Object.values(launch.env) : undefined);
    // A launch that hands back a child already gone (its `exit` emitted before these listeners) is released and reported at once, not waited on.
    const alreadyExited = child.exitCode !== null || child.signalCode !== null;
    const exited = new Promise<void>((resolve) => {
      if (alreadyExited) resolve();
      child.once("exit", () => resolve());
      child.once("close", () => resolve());
    });
    child.once("exit", releaseSandboxState);
    child.once("close", releaseSandboxState);
    if (alreadyExited) releaseSandboxState();
    // Gone means the process no longer exists: it exited, or the spawn produced no process to run. An `error` from a process that has a
    // pid is a fault on a live child; Node emits one when a signal could not be delivered; and must not release it as if it were gone.
    const hasProcess = (): boolean => typeof child.pid === "number" && child.pid > 0;
    child.on("error", () => {
      if (!hasProcess()) releaseSandboxState();
    });
    // Why the child is gone, settled from here on: a child that dies before anyone asks; while the channel is still being set up, or before the caller attaches `onGone`; is
    // still reported, and one that had already exited by the time the launch handed it back (`exitCode`/`signalCode` set, its `exit` possibly already emitted) is reported at once.
    // The status pipe can outlive the exit while the wrapper tears down, so the cause waits for its end.
    const exitedReason = async (code: number | null, signal: NodeJS.Signals | null): Promise<string> =>
      (await sandboxTargetSetupFailed(child)) === true
        ? `[out-of-process-plugin] ${spec.pluginId}: sandbox target environment setup failed`
        : `[out-of-process-plugin] ${spec.pluginId}: child exited code=${String(code)} signal=${String(signal)}`;
    const gone = new Promise<string>((resolve) => {
      if (alreadyExited) {
        void exitedReason(child.exitCode, child.signalCode).then(resolve);
        return;
      }
      child.once("exit", (code, signal) => { void exitedReason(code, signal).then(resolve); });
      child.on("error", (error: Error) => {
        if (!hasProcess()) resolve(`[out-of-process-plugin] ${spec.pluginId}: child error: ${error.message}`);
      });
    });
    let terminated = false;
    const processGroup = confinement === "macos-sandbox" || confinement === "linux-bubblewrap";
    const terminateChild = (): void => {
      spec.windowsAttempt?.closing();
      if (terminated) return;
      terminated = true;
      if (processGroup) {
        terminateManagedProcessGroup(child, TOOL_TIMEOUT_POLICY.pluginChildForceKillMs);
        return;
      }
      const forceTimer = terminateChildProcess(child, TOOL_TIMEOUT_POLICY.pluginChildForceKillMs);
      child.once("exit", () => clearTimeout(forceTimer));
    };
    // Clean stdin EOF can end the leader before the transport would signal it.
    if (processGroup) {
      if (alreadyExited) terminateChild();
      else child.once("exit", terminateChild);
    }
    // A holder that dies takes the grant's guarantee with it; the child it served stops rather than run on a grant nobody holds.
    grant?.onLost(terminateChild);
    let input: Readable = child.stdout;
    let output: Writable = pipe as Writable;
    let channel: Socket | undefined;
    if (windowsLoopback) {
      if (confinement !== "windows-srt") {
        terminateChild();
        throw new Error(
          `[out-of-process-plugin] ${spec.pluginId}: a sandboxed Windows launch came back '${confinement}', not 'windows-srt'`,
        );
      }
      try {
        channel = await connectToAnnouncedChild({
          stdout: child.stdout,
          exited: gone,
          timeoutMs: TOOL_TIMEOUT_POLICY.windowsPluginChildConnectMs,
        });
      } catch (error) {
        terminateChild();
        throw error;
      }
      // The child may have died in the moment the handshake finished, its `exit` not yet delivered: a channel to a dead child is no channel.
      if (child.exitCode !== null || child.signalCode !== null) {
        channel.destroy();
        terminateChild();
        throw new Error(
          `${await exitedReason(child.exitCode, child.signalCode)} as its channel was connected`,
        );
      }
      // stdout now carries nothing the protocol reads; keep it drained and logged, as stderr is.
      child.stdout.on("data", (chunk: Buffer) => {
        log.debug(`[${spec.pluginId}] stdout: ${chunk.toString("utf-8").trimEnd()}`);
      });
      // The transport owns grace for socket EOF and termination for socket errors.
      const connected = channel;
      connected.on("error", (error: Error) => {
        log.debug(`[${spec.pluginId}] channel error: ${error.message}`);
        connected.destroy();
      });
      input = connected;
      output = connected;
    }
    if (spec.launch.kind === "entry") ({ input, output } = pacePluginChildInput(input, output));
    return {
      pid: hasProcess() ? child.pid : undefined,
      confinement,
      waitForExit: () => exited,
      link: {
        input,
        output,
        terminate: (reason) => {
          log.debug(`[${spec.pluginId}] terminating child: ${reason}`);
          channel?.destroy();
          terminateChild();
        },
        onGone: (handler) => {
          void gone.then(handler);
        },
        onFault: (handler) => {
          child.on("error", (error: Error) => {
            if (!hasProcess()) return;
            handler(`[out-of-process-plugin] ${spec.pluginId}: child fault: ${error.message}`);
          });
        },
      },
    };
  } catch (error) {
    if (observesWindowsChildClose) spec.windowsAttempt?.closing();
    else spec.windowsAttempt?.settle("not-created");
    releaseSandboxState();
    throw error;
  }
}

export interface OutOfProcessPluginSpec {
  readonly manifest: PluginManifest;
  readonly auditLog?: (level: "info" | "warn" | "error", message: string, data?: unknown) => void;
  /** How the plugin's process is produced, and so what construct's `entryPath` says (decision 33): the resolved, real path of the plugin's JS module (not
   * of the child runtime) for an `entry` plugin; for a `process` plugin the launch `resolveProcessLaunch` built, whose command path construct carries. */
  readonly launch:
    | { readonly kind: "entry"; readonly entryPath: string }
    | { readonly kind: "process"; readonly command?: never }
    | ({ readonly kind: "process" } & ProcessLaunch);
  /** Defaults to the emitted `plugin-child-main.js` under the runtime asset dir. The plugin runtime always passes the path its composition root resolved (`PluginRuntimeOptions.childEntryPath`: {@link
   * resolvePluginChildEntryPath} in the app, a bundle of the same entry in the tests). It is the path the CONFINED spawn runs for an `entry` launch, so a test that serves a stand-in still runs it under the real wrap and bypasses nothing. */
  readonly childEntryPath?: string;
  /** Internal backend-plan integration. Absent until the policy owner admits this holder;
   * the existing path stays authoritative otherwise. Never infer readiness from the OS or a PID.
   * The planner supplies the holder's staging HOME/temp (`<runtime root>staging<opaque-id>`), the captured
   * filesystem ownership and revocation. The command, arguments, cwd, environment and
   * grants are the host's, from this intent and the envelope; the spawn goes through row 2's admitted
   * `spawnMxcConfinedChild`, whose request forms `command` with `windowsCommandLine(intent.command, intent.args)`
   * and passes `intent.cwd` verbatim. The adapter compares the measured request with the intent exactly and
   * refuses anything else. `windows-mxc` is published through `onChildSpawned` after native spawn and the
   * protocol handshake, and withdrawn when termination begins. Requires `registerSandboxEnvelope`. */
  readonly prepareMxcChild?: (intent: {
    readonly pluginId: string;
    readonly command: string;
    readonly args: readonly string[];
    readonly interpretedFiles?: readonly string[];
    readonly cwd: string;
    /** Where the plugin's data lives; its host-only storage sibling is named from it. */
    readonly pluginDataDir: string;
    /** The child's environment; the planner refuses a loader or SDK override in it before it creates anything. */
    readonly baseEnv: NodeJS.ProcessEnv;
    readonly envelope: DelegatedWorkerConfinement;
  }) => Promise<MxcPluginChildLaunch>;
  readonly registerSandboxEnvelope?: (grants: readonly ChosenSandboxGrant[], pluginRoot: string, pluginDataDir: string) => {
    assertCurrent(): void;
    /** Verified termination: the grants leave with the incarnation. */
    dispose(): void;
    /** Unverified termination: keep the grants in place, fail closed, and refuse replacement. */
    quarantine(reason: string): void;
    /** Termination began; until it is verified or quarantined, no replacement may spawn beside this child. */
    terminating(): void;
  };
  readonly onMalformedCredentialSelector?: (pluginId: string) => void;
  /**
   * Observe the production child, once, after the wrap and the grant re-check
   * and before the protocol starts — so a listener sees every byte. Test-only:
   * no runtime caller passes it (`validate-boundary.test.ts`), and
   * {@link ObservedPluginChild} can observe the child and end its input but
   * cannot replace, re-spawn or terminate it.
   */
  readonly observeChild?: (child: ObservedPluginChild) => void;
  /** Told the confinement a child runs under, once. The existing path reports the wrap the moment the spawn returns, before the grant re-check, so a construction
   * that fails after a child existed still reports that child's confinement. A native child reports `windows-mxc` only after the native spawn AND the protocol
   * handshake succeed (never for a child that died first), and calls the returned function when it begins terminating, which withdraws the marker. Not
   * called when no child was spawned. The runtime records it for the Doctor (`PluginConfinementReport`); it can read a value and nothing more. */
  readonly onChildSpawned?: (confinement: SpawnConfinement) => (() => void) | void;
  /** Takes the consent a person gave for this plugin's next child start, if one waits. */
  readonly takeExtensionStart?: () => ExtensionStartAuthority | undefined;
  /** The install evidence this load was verified against. Part of what a start consent answers for; absent for a load with no receipt. */
  readonly integrity?: object;
  readonly processProvenance?: ProcessEntryProvenance;
  readonly localCapture?: LocalExtensionStartBinding;
  readonly principal?: string;
}

/** The host protocol version this plugin's connection speaks (§3.2). Its declared, served `requires.hostProtocol`. Omission and unserved
 * versions fail before activation on the runtime loader's two paths; this check also protects a direct connection from bypassing that gate. */
export function connectionHostProtocol(manifest: PluginManifest): HostProtocolVersion {
  const declared = manifest.requires?.hostProtocol;
  if (declared !== HOST_PROTOCOL_VERSION) {
    throw new IncompatibleHostProtocolError(manifest.id, { declared: declared ?? null });
  }
  return declared;
}

/** What a plugin child start runs: its manifest (id, version, declared entry and roots), the kind of launch, and the install
 * evidence the load was verified against (the artifact hash, where one exists). A consent answers exactly this, so an upgraded,
 * reinstalled or edited plugin is asked about again. The paths of one activation are left out on purpose: every activation runs
 * from its own generation directory, and a consent given for a start must still fit that same plugin's next attempt.
 * A load with no receipt (a local-dev plugin) is named by its manifest alone, so an edit to its code that leaves the manifest as it
 * was is the same start. That code is the user's own, edited by the user; it is not the replaced artifact this binding guards against. */
export function pluginChildStartIdentity(facts: {
  readonly manifest: PluginManifest;
  readonly launchKind: OutOfProcessPluginSpec["launch"]["kind"];
  readonly integrity?: object | undefined;
}): string {
  return extensionStartIdentity({ pluginId: facts.manifest.id, manifest: facts.manifest, launchKind: facts.launchKind, integrity: facts.integrity ?? null });
}

/** Build the factory the lifecycle calls in place of the in-process one. The returned factory does the whole of the boundary's setup; spawn, dispatcher assembly, construct; inside ONE call, which is what puts it under
 * the host's existing `runPluginFactoryWithTimeout`. A child that never finishes constructing therefore fails the plugin exactly as a factory that never resolves does today, with no new timeout policy invented for it. */
export function createOutOfProcessPluginFactory(
  spec: OutOfProcessPluginSpec,
): RuntimePluginFactory {
  const childEntryPath = spec.childEntryPath ?? resolvePluginChildEntryPath();
  const pluginId = spec.principal ?? spec.manifest.id;
  const key = windowsExtensionKey("plugin-child", pluginId, "entry");
  // Quarantine, termination tracking and the replacement refusal all live on the registration; without it a
  // native child could outlive an unverified termination unnoticed.
  if (spec.prepareMxcChild && !spec.registerSandboxEnvelope) {
    throw new MxcProcessContractError("Native plugin launch requires a sandbox envelope registration");
  }

  const factory = async (context: PluginRuntimeContext): Promise<RuntimePlugin> => {
    const attempt = openWindowsExtensionAttempt(key);
    try {
      return await startPluginChild(context, attempt);
    } finally {
      attempt.abandon();
    }
  };
  const startPluginChild = async (context: PluginRuntimeContext, attempt: WindowsExtensionAttempt): Promise<RuntimePlugin> => {
    // A native launch is admitted by row 2's own native-entry guard; the legacy guard refuses a selected container plan.
    // The factory, the child spawn and its wrap are three crossings of one start: they share this consent.
    const integrity = spec.localCapture?.capture.receipt ?? spec.integrity;
    const retry = getTrustedWindowsRetry(pluginChildStartKey(pluginId));
    const tryMxc = spec.prepareMxcChild !== undefined || (retry !== undefined && isMxcExtensionBackendSelected());
    const platformCandidate = !tryMxc && spec.launch.kind === "entry"
      && windowsExtensionPlatformCandidate();
    if (retry && (spec.launch.kind !== "entry" || (!tryMxc && !isWindowsExtensionAccountConfinementActive()
      && (!platformCandidate || retry.cause.kind !== "unsupported-isolation-backend")))) {
      throw new MxcProcessContractError("The deferred Windows plugin admission no longer stands");
    }
    const nativePath = tryMxc || platformCandidate;
    if (nativePath && !spec.registerSandboxEnvelope) {
      throw new MxcProcessContractError("Managed plugin launch requires a sandbox envelope registration");
    }
    const extensionStart = nativePath ? undefined : {
      identity: pluginChildStartIdentity({ manifest: spec.manifest, launchKind: spec.launch.kind, integrity }),
      authority: retry ? undefined : spec.takeExtensionStart?.(),
    };
    if (extensionStart) assertExtensionStartAllowed({ start: { key: pluginChildStartKey(pluginId), ...extensionStart } });
    // Refused before anything is spawned. `runtime/index.ts` refuses the same manifest at every load path; this is the spawn path's
    // own copy of the rule, so a factory reached any other way cannot start a child that would be told a version it does not speak.
    const hostProtocolVersion = connectionHostProtocol(spec.manifest);
    const local = spec.localCapture;
    const assertLocalCurrent = () => {
      if (!local) return;
      assertLocalExtensionStart(local);
      assertRetainedLocalCapture(local.capture);
      if (context.pluginRoot !== local.capture.pluginRoot || spec.manifest.id !== local.capture.receipt.pluginId
        || spec.manifest.version !== local.capture.receipt.version) {
        throw new MxcProcessContractError("Local plugin child does not match its retained capture");
      }
    };
    if (local) {
      assertLocalCurrent();
      await local.capture.verify();
      assertLocalCurrent();
    }
    let processLaunch: ProcessLaunch | undefined;
    if (spec.launch.kind === "process" && spec.prepareMxcChild) {
      if (process.platform === "win32") throw new ProcessEntryUnconfinedError();
      if (!local) assertProcessEntryAdmitted(spec.manifest, spec.processProvenance);
      processLaunch = resolveProcessLaunch(spec.manifest, context.pluginRoot, context.pluginDataDir);
      assertConfiguredLauncherEnvironment(processLaunch.env);
    }
    // A `process` launch requires live process confinement, and a holder admits only the reference child runtime.
    // Check this after the start gate so a start that needs per-start consent still reports that requirement first.
    if (spec.launch.kind === "process" && !spec.prepareMxcChild
      && (!isPluginWorkerConfinementActive() || processLaunchRefusedOnThisPlatform())) {
      throw new ProcessEntryUnconfinedError();
    }
    if (spec.launch.kind === "process" && !processLaunch) {
      processLaunch = spec.launch.command === undefined
        ? resolveProcessLaunch(spec.manifest, context.pluginRoot, context.pluginDataDir)
        : spec.launch;
    }
    const entryPath = spec.launch.kind === "entry" ? spec.launch.entryPath : processLaunch?.command;
    if (!entryPath) throw new Error("Plugin child launch entry is missing");
    const hostApi = context.hostApi as unknown as DispatchableHostApi;
    // Derived ONCE, here, and then held: the spawn wraps the child with it and the dispatch table checks delegated workers against it, so the two cannot be looking at different answers
    // to the same question. Deriving it before the spawn is also what makes a refused widening fail construction rather than produce a child confined more narrowly than the host decided.
    const chosenGrants: ChosenSandboxGrant[] = [];
    const envelope = derivePluginChildEnvelope({
      pluginId,
      ...(spec.manifest.sandbox === undefined ? {} : { sandbox: spec.manifest.sandbox }),
      pluginRoot: context.pluginRoot,
      pluginDataDir: context.pluginDataDir,
      configValue: (key) => hostApi.config.get(key),
      onUserChosenDirectory: (grant) => chosenGrants.push(grant),
    });
    const registration = spec.registerSandboxEnvelope?.(chosenGrants, context.pluginRoot, context.pluginDataDir);
    // Both launch paths receive the same captured envelope used by the effect boundary.
    let child: ConfinedPluginChild | MxcPluginChild | undefined;
    // A native child's `windows-mxc` marker is published only after the handshake and withdrawn when it begins terminating.
    let nativeRevoked = false;
    let withdrawConfinement: (() => void) | undefined;
    try {
      if (nativePath) {
        // Derived before the planner creates anything, so nothing between its staging and the adapter can strand it.
        const baseEnv = buildSafeChildEnv(processLaunch ? undefined : { ELECTRON_RUN_AS_NODE: "1" });
        const posix = processLaunch && process.platform !== "win32" ? resolvePosixHolderLaunch(processLaunch.command, baseEnv) : undefined;
        const intent = { pluginId, command: posix?.command ?? processLaunch?.command ?? process.execPath,
          args: processLaunch ? [...(posix?.prefix ?? []), ...processLaunch.args] : [childEntryPath],
          cwd: context.pluginRoot, baseEnv,
          ...(posix ? { interpretedFiles: posix.files.filter((file) => file !== posix.command) } : {}),
          ...(processLaunch ? { processEnv: processLaunch.env } : {}) };
        const floorPierces = declaredHostDirectoryFloorPierces(spec.manifest.sandbox);
        const terminating = () => {
          attempt.closing();
          nativeRevoked = true;
          withdrawConfinement?.();
          registration?.terminating();
        };
        const startMxc = async (retainProtectedNameProof?: (proof: MxcProtectedNameProof) => void) => {
          const prepare = spec.prepareMxcChild ?? (isMxcExtensionBackendSelected() ? prepareMxcPluginChildLaunch : undefined);
          if (!prepare) throw new MxcProcessContractError("Container plugin launch plan is unavailable");
          attempt.assertPrepare("mxc");
          const launch = await prepare({ ...intent, pluginDataDir: context.pluginDataDir, envelope });
          // Admission can await an incumbent's exit, so recheck its registration before and after spawn.
          return await spawnMxcPluginChild({
            ...launch,
            signal: local ? AbortSignal.any([launch.signal, local.signal]) : launch.signal,
            assertCurrent: phase => {
              assertLocalCurrent();
              registration?.assertCurrent();
              launch.assertCurrent();
              if (phase === "create") attempt.assertCreate("mxc");
            },
          }, {
            ...intent,
            envelope,
            floorPierces,
          }, terminating, retainProtectedNameProof).catch((error: unknown) => {
            // Once the adapter reports unverified cleanup, a host offer cannot release this attempt.
            if (error instanceof PluginChildTerminationUnverifiedError) attempt.settle("unconfirmed");
            throw error;
          });
        };
        let native: MxcPluginChild | undefined;
        let limitation: MxcProtectedNameLimitationError | undefined;
        if (tryMxc) {
          try {
            native = await startMxc();
          } catch (error) {
            if (process.platform !== "win32" || spec.launch.kind !== "entry" || !(error instanceof MxcProtectedNameLimitationError)) {
              throw error;
            }
            limitation = error;
          }
        }
        if (native === undefined) {
          if (spec.launch.kind !== "entry") throw new ProcessEntryUnconfinedError();
          const resources = getConfiguredHostResources();
          const start = await startTrustedWindowsExtension({
            kind: "plugin-child", componentId: pluginId, attempt, waitingKey: pluginChildStartKey(pluginId),
            source: context.pluginRoot,
            generation: pluginChildStartIdentity({ manifest: spec.manifest, launchKind: "entry", integrity }),
            command: intent.command, args: intent.args, scripts: [childEntryPath, entryPath],
            ...(resources?.isPackaged ? { bootstrapArchive: join(resources.resourcePath, "app.asar") } : {}),
            cwd: intent.cwd, environment: intent.baseEnv,
            assertCurrent: () => { assertLocalCurrent(); registration?.assertCurrent(); },
            ...(local ? { signal: local.signal } : {}),
            ...(limitation ? { limitation } : {}),
          }, startMxc).catch((error: unknown) => {
            if (error instanceof MxcProcessCleanupError) {
              throw new PluginChildTerminationUnverifiedError(pluginId, { cause: error });
            }
            throw error;
          });
          if (start.route === "mxc") {
            native = start.process;
          } else {
            native = attachMxcPluginChild(windowsExtensionJobTransport(start.process), {
              signal: new AbortController().signal, release: () => Promise.resolve(),
            }, pluginId, "unconfined");
            native.onTerminating(terminating);
            void start.process.exit.then(outcome => attempt.settle(outcome.kind === "unconfirmed" ? "unconfirmed" : "verified"));
          }
        }
        child = native;
        attempt.live();
        // Named only once the child is admitted and running, so a refused launch records no notice.
        for (const notice of userDenyInsidePierceNotices(floorPierces)) log.warn(notice);
        logUserDeniesInsidePierces(pluginId, floorPierces);
        // Whoever starts termination (teardown, a transport fault, revocation or the child's own exit), the
        // registration learns at once, and an unverified result quarantines it without waiting for onClosed,
        // which a fault-driven termination never reaches.
        void native.waitForExit().then(() => attempt.settle("verified"), (cleanupError: unknown) => {
          attempt.settle("unconfirmed");
          registration?.quarantine(new PluginChildTerminationUnverifiedError(pluginId, { cause: cleanupError }).message);
        });
      } else child = await spawnConfinedPluginChild({
        pluginId,
        ...(extensionStart ? { extensionStart } : {}),
        envelope,
        assertStillValid: () => {
          assertLocalCurrent();
          registration?.assertCurrent();
          attempt.assertPrepare(isPluginWorkerConfinementActive() ? "account" : "legacy");
        },
        ...(process.platform === "win32" ? { windowsAttempt: attempt } : {}),
        socketDir: resolvePluginSocketDir(context.pluginDataDir),
        launch: processLaunch ? { kind: "process", ...processLaunch } : { kind: "entry", childEntryPath },
      });
      if ("confinement" in child) spec.onChildSpawned?.(child.confinement);
      registration?.assertCurrent();
      assertLocalCurrent();
    } catch (error) {
      let failure = error;
      if (nativePath && !child) attempt.settle(error instanceof PluginChildTerminationUnverifiedError ? "unconfirmed" : "not-created");
      if (child) {
        child.link.terminate(`refused after spawn: ${errorMessage(error)}`);
        try {
          await child.waitForExit?.();
        } catch (cleanupError) {
          failure = terminationUnverified(pluginId, error, cleanupError);
        }
      }
      // Unverified termination keeps the registration with its launch lease; the runtime quarantines the lifecycle.
      if (failure instanceof PluginChildTerminationUnverifiedError) registration?.quarantine(failure.message);
      else registration?.dispose();
      throw failure;
    }
    const spawned = child;
    if (local && !spec.prepareMxcChild) {
      const abort = () => spawned.link.terminate("Local plugin capture was revoked");
      local.signal.addEventListener("abort", abort, { once: true });
      spawned.link.onGone(() => local.signal.removeEventListener("abort", abort));
      if (local.signal.aborted) abort();
    }

    if (spec.observeChild) {
      const { link } = spawned;
      spec.observeChild({
        pid: spawned.pid,
        onStdout: (listener) => {
          link.input.on("data", listener);
        },
        endInput: () => {
          link.output.end();
        },
        exited: new Promise<string>((resolve) => link.onGone(resolve)),
      });
    }

    // The SAME envelope value the spawn received, so the boundary checks delegated workers against the jail the child actually runs in.
    const table = createBoundHostApiDispatchTable(
      hostApi,
      envelope,
      spec.onMalformedCredentialSelector
        ? () => spec.onMalformedCredentialSelector?.(pluginId)
        : undefined,
    );
    let session: Awaited<ReturnType<typeof openPluginProtocolSession>>;
    try {
      session = await openPluginProtocolSession({
        pluginId,
        manifest: spec.manifest,
        hostProtocolVersion,
        link: spawned.link,
        context,
        entryPath,
        table,
        ...(spec.auditLog ? { auditLog: spec.auditLog } : {}),
        onClosed: async () => {
          try {
            await spawned.waitForExit?.();
          } catch (cleanupError) {
            // Unverified termination keeps the registration quarantined with its launch lease.
            const failure = new PluginChildTerminationUnverifiedError(pluginId, { cause: cleanupError });
            registration?.quarantine(failure.message);
            throw failure;
          }
          registration?.dispose();
        },
      });
    } catch (error) {
      // The session starts teardown on a bring-up failure but does not wait for it. A native child's exit
      // settles within the primitive's own disposal deadline, and this whole factory is bounded by the
      // runtime's factory deadline, so the refusal is reported only once termination is known: an
      // unverified one quarantines before the runtime releases the lifecycle lock.
      if (!nativePath) throw error;
      try {
        await spawned.waitForExit?.();
      } catch (cleanupError) {
        const failure = terminationUnverified(pluginId, error, cleanupError);
        registration?.quarantine(failure.message);
        throw failure;
      }
      // Verified: release now rather than racing the session's own release, so a retry is not refused.
      registration?.dispose();
      throw error;
    }
    if (nativePath) {
      // Native spawn and transport setup have both succeeded; a child that began terminating meanwhile is never reported.
      if (!nativeRevoked) withdrawConfinement = spec.onChildSpawned?.((child as MxcPluginChild).containerConfinement) ?? undefined;
      // The channel and `teardown` stay here: the lifecycle gets the instance, whose `stop` is its one hand on the child's lifetime.
      nativeInstances.add(session.instance);
    }
    return session.instance;
  };
  if (spec.prepareMxcChild || (spec.launch.kind === "entry" && windowsExtensionPlatformCandidate())) nativeFactories.add(factory);
  else childFactories.add(factory);
  return factory;
}

const nativeFactories = new WeakSet<RuntimePluginFactory>();
const childFactories = new WeakSet<RuntimePluginFactory>();
const nativeInstances = new WeakSet<RuntimePlugin>();

/** The runtime's deadline for one factory call: a native child also needs startup, construct and disposal time, and an srt-win child
 * (the same test `spawnConfinedPluginChild` grants by) its setup, connect and construct. */
export function pluginFactoryDeadlineMs(factory: RuntimePluginFactory, fallbackMs: number): number {
  if (nativeFactories.has(factory)) return Math.max(fallbackMs, nativePluginChildFactoryBudgetMs());
  if (childFactories.has(factory) && process.platform === "win32" && isPluginWorkerConfinementActive()) {
    return Math.max(fallbackMs, windowsSrtPluginChildFactoryBudgetMs());
  }
  return fallbackMs;
}

/** The runtime's stop budget for one instance: a native child's stop includes the owned process's disposal deadline. */
export function pluginStopBudgetMs(instance: RuntimePlugin, fallbackMs: number): number {
  return nativeInstances.has(instance) ? Math.max(fallbackMs, nativePluginChildStopBudgetMs()) : fallbackMs;
}
