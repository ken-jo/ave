import { windowsExtensionJobTransport } from "../../permissions/windows-extension-job.js";
import { hostExecutable, getConfiguredHostResources } from "../../main/host-resources.js";
import { openWindowsExtensionAttempt, windowsExtensionKey, type WindowsExtensionAttempt } from "../../permissions/windows-extension-lifecycle.js";
import { startWindowsExtension, windowsExtensionPlatformCandidate, type WindowsExtensionManagedStart } from "../../permissions/windows-extension-launch.js";
import { MxcProcessCleanupError } from "../../permissions/mxc-extension-errors.js";
import { mxcHolderAppEntry } from "../../permissions/mxc-holder-host.js";
import type { PluginDirectoryReadGrantSnapshot } from "../../permissions/plugin-directory-read-grants.js";
import { PluginDirectoryReadGrantError } from "../../permissions/plugin-directory-read-grant-types.js";
import { withLocalityDecision } from "../../shared/local-path-io.js";
import { bindAveHomeAuthority, bindAveHomeFilesSync } from "../../shared/ave-home-authority.js";
/** Isolated factories preserve the runtime contract (docs/blueprints/plugin-process-isolation.md).
 * Worker confinement is independent of shell confinement: disabled children receive no isolation relaxation; enabled wrapping is mandatory and failure prevents loading. */
import { statSync } from "node:fs";
import { sameFileIdentity, type FileIdentity } from "../../lib/file-identity.js";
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
  resolvePluginChildEntryPath,
  spawnConfinedChild,
  type SpawnConfinement,
} from "../../permissions/confined-child.js";
import { liveMxcPluginChildHolder } from "../../permissions/mxc-holder-lifetime.js";
import { delegateWindowsWorker, runAsUnconfinedPlugin } from "../../permissions/worker-spawn.js";
import type { ManagedPythonBinding } from "../../permissions/managed-python-worker.js";
import { createSandboxProcessHome } from "../../permissions/sandbox-process-home.js";
import {
  assertExtensionStartAllowed,
  appOwnedSandboxPrivateRoots,
  aveHomeReadBoundaryCovering,
  protectedReadDenyCovering,
  userDenyInsidePierceNotices,
} from "../../permissions/os-sandbox.js";
import { extensionStartIdentity, pluginChildStartKey, type ExtensionStartAuthority } from "../../permissions/extension-start-consent.js";
import { assertWriteGrantsOutsideConfinementState, ConfinementStateWriteGrantError, declaredConfinementStatePaths } from "../../permissions/confinement-state-paths.js";
import {
  resolvePluginSocketDir,
  writeGrantsReachingHostStorage,
} from "../plugin-storage-layout.js";
import { buildSafeChildEnv } from "../../tools/safe-env.js";
import { terminateChildProcess } from "../../tools/terminate-child-process.js";
import { programSearchPathPending } from "../../main/program-search-path.js";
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
import { declaredHostDirectoryFloorPierces, HOST_DIRECTORY_CATALOG } from "../sandbox-authority.js";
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
  CHILD_PRIVATE_STDIO_TRANSPORT_ARG,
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
import { nativePluginChildFactoryBudgetMs, nativePluginChildStopBudgetMs, pluginChildTerminationBudgetMs, TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { ManagedPythonUnverifiedError, MxcProcessContractError } from "../../permissions/mxc-extension-errors.js";
import { assertConfiguredLauncherEnvironment } from "../../permissions/launcher-environment.js";
import { resolvePosixHolderLaunch } from "../../sandbox/wrap-bundled-command.js";
import { killChild } from "../../shared/process-signal.js";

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
  // write one could always write the other. What it does is make the ONE place a plugin may bind a Unix socket exist for every confined child, so the spawn can register that place with the sandbox runtime unconditionally instead of only for the plugins someone remembered.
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
  /** Every root the child may reach, as {@link derivePluginChildEnvelope} produced it. Carried as ONE value rather than as the two directories it used to be spelled out as, so the sandbox wrap below and the delegated-worker check in `host-api-dispatcher.ts` are looking at the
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
  /** The confinement reported by the child adapter. */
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

/** On holder platforms, the legacy spawn cannot supply process-kind confinement. */
function processLaunchRefusedOnThisPlatform(): boolean {
  return isContainerHolderRouteEnabled(process.platform);
}

/** Writes include the envelope, private home, principal temp, and runtime device defaults; protect bundle roots while permitting own data.
 * Read re-allows require a covering install-root deny on macOS/Linux; an unresolved symlinked sibling remains a residual.
 */
export async function spawnConfinedPluginChild(
  spec: ConfinedPluginChildSpec,
): Promise<ConfinedPluginChild> {
  if (process.platform === "win32" && isMxcExtensionBackendSelected()) {
    throw new MxcProcessContractError("Windows plugin confinement requires a container holder");
  }
  // A spawn its factory did not identify presents no start, so no consent passes for it.
  const extensionStart = spec.extensionStart === undefined ? undefined : { key: pluginChildStartKey(spec.pluginId), ...spec.extensionStart };
  assertExtensionStartAllowed(extensionStart ? { start: extensionStart } : {});
  const { launch } = spec;
  const processLaunch = launch.kind === "process";
  if (processLaunch && processLaunchRefusedOnThisPlatform()) throw new ProcessEntryUnconfinedError();
  spec.assertStillValid?.();
  const admitStart = bindAveHomeAuthority();
  admitStart();
  const sandboxHome = createSandboxProcessHome();
  try {
    // Materialize the plugin's declared directories before starting its child.
    // Keep creation inside cleanup handling so refusal cannot leak the private home; creation failure prevents plugin loading.
    // Only boot creates the runtime boundary: a recursive mkdir of a runtime child must not recreate a moved one unprotected.
    const runtimeBoundary = join(aveHome(), AVE_HOME_RUNTIME_DIRECTORY);
    if ([...spec.envelope.read, ...spec.envelope.write].some((directory) => isPathWithin(runtimeBoundary, directory))) {
      assertAveHomeRuntimeBoundary();
    }
    for (const directory of [...spec.envelope.read, ...spec.envelope.write]) {
      bindAveHomeFilesSync(directory).mkdir(directory, { recursive: true, mode: 0o700 });
    }
    const command = processLaunch ? launch.command : hostExecutable();
    const args = processLaunch ? launch.args : [launch.childEntryPath];
    const baseEnv = buildSafeChildEnv(processLaunch ? undefined : { ELECTRON_RUN_AS_NODE: "1" });
    const extraEnv = { ...(processLaunch ? launch.env : undefined), ...sandboxHome.env };
    const referenceStdio = !processLaunch;
    const { child, confinement } = await spawnConfinedChild({
      command,
      args: referenceStdio ? [...args, CHILD_PRIVATE_STDIO_TRANSPORT_ARG] : args,
      label: `plugin-child:${spec.pluginId}`,
      ...(extensionStart ? { extensionStart } : {}),
      egressOwner: { kind: "worker", role: "plugin-child", pluginId: spec.pluginId },
      requireWrap: processLaunch,
      requireProcessGroupReaper: processLaunch,
      baseEnv,
      extraEnv,
      // The reference runtime's fd 0 is inert. Its owner reads fd 3 or the authenticated socket.
      stdio: referenceStdio ? ["ignore", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
      ...(spec.windowsAttempt ? { windowsAttempt: spec.windowsAttempt } : {}),
      assertStillValid: () => {
        spec.assertStillValid?.();
        admitStart();
      },
    });
    if (processLaunch && confinement !== "macos-sandbox" && confinement !== "linux-bubblewrap") {
      killChild(child, "SIGKILL");
      throw new ProcessEntryUnconfinedError();
    }
    const pipe = referenceStdio ? child.stdio[PLUGIN_CHILD_INPUT_FD] : child.stdin;
    if (!child.stdout || !(pipe instanceof Writable)) {
      killChild(child, "SIGKILL");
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
    child.once("exit", sandboxHome.cleanup);
    child.once("close", sandboxHome.cleanup);
    if (alreadyExited) sandboxHome.cleanup();
    // Gone means the process no longer exists: it exited, or the spawn produced no process to run. An `error` from a process that has a
    // pid is a fault on a live child; Node emits one when a signal could not be delivered; and must not release it as if it were gone.
    const hasProcess = (): boolean => typeof child.pid === "number" && child.pid > 0;
    child.on("error", () => {
      if (!hasProcess()) sandboxHome.cleanup();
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
      if (terminated) return;
      terminated = true;
      const startedAt = performance.now();
      const elapsedMs = () => Math.round(performance.now() - startedAt);
      const running = () => child.exitCode === null && child.signalCode === null;
      const logEnd = (code: number | null, signal: NodeJS.Signals | null) =>
        log.info({ pluginId: spec.pluginId, code, signal, elapsedMs: elapsedMs() }, "plugin process ended");
      if (running()) child.once("exit", logEnd);
      else logEnd(child.exitCode, child.signalCode);
      if (processGroup) {
        terminateManagedProcessGroup(child, TOOL_TIMEOUT_POLICY.pluginChildForceKillMs);
        return;
      }
      const forceTimer = terminateChildProcess(child, TOOL_TIMEOUT_POLICY.pluginChildForceKillMs, {
        onSignal: (signal, delivered) => {
          if (delivered || !running()) return;
          log.warn({ pluginId: spec.pluginId, signal, elapsedMs: elapsedMs() }, "plugin process did not accept the signal");
        },
      });
      child.once("exit", () => clearTimeout(forceTimer));
    };
    // Clean stdin EOF can end the leader before the transport would signal it.
    if (processGroup) {
      if (alreadyExited) terminateChild();
      else child.once("exit", terminateChild);
    }
    let input: Readable = child.stdout;
    let output: Writable = pipe;
    if (spec.launch.kind === "entry") {
      // The private pipe is duplex on Windows but only carries input. Close both halves
      // once all writes are acknowledged so the child sees EOF without waiting for a read.
      if (process.platform === "win32") pipe.once("finish", () => pipe.destroy());
      ({ input, output } = pacePluginChildInput(input, output));
    }
    return {
      pid: hasProcess() ? child.pid : undefined,
      confinement,
      waitForExit: () => exited,
      link: {
        input,
        output,
        terminate: (reason) => {
          log.debug(`[${spec.pluginId}] terminating child: ${reason}`);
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
    sandboxHome.cleanup();
    throw error;
  }
}

export interface OutOfProcessPluginSpec {
  readonly managedPython?: ManagedPythonBinding;
  /** The plugin declares host-managed Python and was prepared before a container was selected. */
  readonly managedPythonMissing?: true;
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
  readonly registerSandboxEnvelope?: (grants: readonly ChosenSandboxGrant[], pluginRoot: string, pluginDataDir: string,
    writeRoots?: readonly string[], directoryRead?: {
      readonly grantIds: readonly string[];
      readonly managedPython?: ManagedPythonBinding;
    }) => {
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
  readonly requireNativeConfinement?: boolean;
  readonly captureDirectoryReadGrants?: () => PluginDirectoryReadGrantSnapshot;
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
    const searchPath = programSearchPathPending();
    if (searchPath) await searchPath;
    const directoryReadGrants = spec.captureDirectoryReadGrants?.();
    const hasDirectoryReadGrants = (directoryReadGrants?.grants.length ?? 0) > 0;
    const attempt = openWindowsExtensionAttempt(key);
    try {
      return await startWindowsExtension(spec.launch.kind === "entry" ? {
        kind: "plugin-child", componentId: pluginId, attempt, waitingKey: pluginChildStartKey(pluginId),
        ...(spec.requireNativeConfinement || hasDirectoryReadGrants ? { isolation: "required" as const } : {}),
        assertCurrent: () => {
          if (spec.localCapture) assertLocalExtensionStart(spec.localCapture);
          directoryReadGrants?.assertCurrent();
        },
        ...(spec.localCapture ? { signal: spec.localCapture.signal } : {}),
      } : undefined, {
        mxcSelected: () => spec.prepareMxcChild !== undefined,
        retryMxc: true,
        ordinary: deferred => startPluginChild(context, attempt, deferred, directoryReadGrants),
        managed: start => startPluginChild(context, attempt, false, directoryReadGrants, start),
      });
    } finally {
      attempt.abandon();
    }
  };
  const startPluginChild = async (context: PluginRuntimeContext, attempt: WindowsExtensionAttempt, retry: boolean,
    directoryReadGrants: PluginDirectoryReadGrantSnapshot | undefined, startManaged?: WindowsExtensionManagedStart): Promise<RuntimePlugin> => {
    // A native launch is admitted by row 2's own native-entry guard; the legacy guard refuses a selected container plan.
    // The factory, the child spawn and its wrap are three crossings of one start: they share this consent.
    const integrity = spec.localCapture?.capture.receipt ?? spec.integrity;
    const nativePath = startManaged !== undefined;
    const approvedReads = directoryReadGrants?.grants ?? [];
    if (approvedReads.length > 0 && (process.platform !== "win32" || !nativePath || !spec.prepareMxcChild)) {
      throw new PluginDirectoryReadGrantError("plugin-read-root-unverified");
    }
    if (spec.requireNativeConfinement && (!nativePath || !spec.prepareMxcChild)) {
      throw new MxcProcessContractError("Native confinement is unavailable for plugin recovery");
    }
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
    if (spec.launch.kind === "process" && !spec.prepareMxcChild) {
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
    const baseEnvelope = derivePluginChildEnvelope({
      pluginId,
      ...(spec.manifest.sandbox === undefined ? {} : { sandbox: spec.manifest.sandbox }),
      pluginRoot: context.pluginRoot,
      pluginDataDir: context.pluginDataDir,
      configValue: (key) => hostApi.config.get(key),
      onUserChosenDirectory: (grant) => chosenGrants.push(grant),
    });
    const envelope = directoryReadGrants === undefined ? baseEnvelope : {
      ...baseEnvelope,
      read: Object.freeze([...new Set([...baseEnvelope.read, ...approvedReads.map(grant => grant.canonicalPath)])]),
      directoryReadGrants,
    };
    const registration = directoryReadGrants === undefined
      ? spec.registerSandboxEnvelope?.(chosenGrants, context.pluginRoot, context.pluginDataDir)
      : spec.registerSandboxEnvelope?.(chosenGrants, context.pluginRoot, context.pluginDataDir, envelope.write, {
        grantIds: approvedReads.map(grant => grant.grantId),
        ...(hostApi.spawnWorker && spec.managedPython ? { managedPython: spec.managedPython } : {}),
      });
    // Both launch paths receive the same captured envelope used by the effect boundary.
    let recoveringStopDeadline = false;
    let child: ConfinedPluginChild | MxcPluginChild | undefined;
    // A native child's `windows-mxc` marker is published only after the handshake and withdrawn when it begins terminating.
    let nativeRevoked = false;
    let withdrawConfinement: (() => void) | undefined;
    try {
      if (startManaged) {
        // Derived before the planner creates anything, so nothing between its staging and the adapter can strand it.
        const baseEnv = buildSafeChildEnv(processLaunch ? undefined : { ELECTRON_RUN_AS_NODE: "1" });
        const posix = processLaunch && process.platform !== "win32" ? resolvePosixHolderLaunch(processLaunch.command, baseEnv) : undefined;
        const managedEntry = mxcHolderAppEntry(childEntryPath);
        const intent = { pluginId, command: posix?.command ?? processLaunch?.command ?? hostExecutable(),
          args: processLaunch ? [...(posix?.prefix ?? []), ...processLaunch.args] : [managedEntry],
          cwd: context.pluginRoot, baseEnv,
          ...(posix ? { interpretedFiles: posix.files.filter((file) => file !== posix.command) } : {}),
          ...(processLaunch ? { processEnv: processLaunch.env } : {}) };
        const floorPierces = declaredHostDirectoryFloorPierces(spec.manifest.sandbox);
        const terminating = () => {
          nativeRevoked = true;
          withdrawConfinement?.();
          registration?.terminating();
        };
        const result = await startManaged({
          mxc: async admission => {
            const prepare = spec.prepareMxcChild ?? (isMxcExtensionBackendSelected() ? prepareMxcPluginChildLaunch : undefined);
            if (!prepare) throw new MxcProcessContractError("Container plugin launch plan is unavailable");
            // Prepared before the container was selected: the runtime prepares and starts again.
            if (spec.managedPythonMissing) throw new ManagedPythonUnverifiedError();
            attempt.assertPrepare("mxc");
            const launch = await prepare({ ...intent, pluginDataDir: context.pluginDataDir, envelope });
            // Admission can await an incumbent's exit, so recheck its registration before and after spawn.
            return await spawnMxcPluginChild({
              ...launch,
              signal: local ? AbortSignal.any([launch.signal, local.signal]) : launch.signal,
              assertCurrent: () => {
                assertLocalCurrent();
                registration?.assertCurrent();
                directoryReadGrants?.assertCurrent();
                launch.assertCurrent();
              },
            }, {
              ...intent,
              envelope,
              floorPierces,
            }, terminating, { ...admission, attempt });
          },
          readDefinition: () => {
            if (approvedReads.length > 0) throw new PluginDirectoryReadGrantError("plugin-read-root-unverified");
            if (spec.launch.kind !== "entry") throw new ProcessEntryUnconfinedError();
            assertLocalCurrent();
            registration?.assertCurrent();
            const resources = getConfiguredHostResources();
            return {
              source: context.pluginRoot,
              generation: pluginChildStartIdentity({ manifest: spec.manifest, launchKind: "entry", integrity }),
              ...(local ? { packageHash: local.capture.receipt.artifactSha256, assertPackageCurrent: assertLocalCurrent } : {}),
              command: intent.command, args: intent.args, scripts: [managedEntry, spec.launch.entryPath],
              ...(resources?.isPackaged ? { bootstrapArchive: join(resources.resourcePath, "app.asar") } : {}),
              cwd: intent.cwd, environment: intent.baseEnv,
            };
          },
        }).catch((error: unknown) => {
          if (error instanceof MxcProcessCleanupError) {
            throw new PluginChildTerminationUnverifiedError(pluginId, { cause: error });
          }
          throw error;
        });
        const native = result.route === "mxc" ? result.process : attachMxcPluginChild(windowsExtensionJobTransport(result.process), {
          signal: new AbortController().signal, release: () => Promise.resolve(),
        }, pluginId, "unconfined");
        if (result.route === "ordinary-windows") {
          native.onTerminating(terminating);
        }
        child = native;
        // Named only once the child is admitted and running, so a refused launch records no notice.
        for (const notice of userDenyInsidePierceNotices(floorPierces)) log.warn(notice);
        logUserDeniesInsidePierces(pluginId, floorPierces);
        // Whoever starts termination (teardown, a transport fault, revocation or the child's own exit), the
        // registration learns at once, and an unverified result quarantines it without waiting for onClosed,
        // which a fault-driven termination never reaches.
        native.waitForExit().catch((cleanupError: unknown) => {
          if (!recoveringStopDeadline) {
            registration?.quarantine(new PluginChildTerminationUnverifiedError(pluginId, { cause: cleanupError }).message);
          }
        });
      } else child = await spawnConfinedPluginChild({
        pluginId,
        ...(extensionStart ? { extensionStart } : {}),
        envelope,
        assertStillValid: () => {
          assertLocalCurrent();
          registration?.assertCurrent();
          attempt.assertPrepare("legacy");
        },
        ...(process.platform === "win32" ? { windowsAttempt: attempt } : {}),
        socketDir: resolvePluginSocketDir(context.pluginDataDir),
        launch: processLaunch ? { kind: "process", ...processLaunch } : { kind: "entry", childEntryPath },
      });
      if ("confinement" in child) spec.onChildSpawned?.(child.confinement);
      registration?.assertCurrent();
      directoryReadGrants?.assertCurrent();
      assertLocalCurrent();
    } catch (error) {
      let failure = error;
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
    const workerParent = "containerConfinement" in spawned && spawned.containerConfinement === "windows-mxc" ? { holder: liveMxcPluginChildHolder(pluginId) } : undefined;
    const delegateWorker = hostApi.spawnWorker;
    const boundHostApi = (workerParent || spec.managedPython) && delegateWorker ? {
      ...hostApi,
      spawnWorker: (worker: Parameters<typeof delegateWorker>[0]) => delegateWindowsWorker(workerParent?.holder, worker,
        effective => delegateWorker.call(hostApi, effective), spec.managedPython, directoryReadGrants),
    } : process.platform === "win32" && !startManaged && delegateWorker ? {
      ...hostApi,
      spawnWorker: (worker: Parameters<typeof delegateWorker>[0]) => runAsUnconfinedPlugin(() => delegateWorker.call(hostApi, worker)),
    } : hostApi;
    const table = createBoundHostApiDispatchTable(
      boundHostApi,
      envelope,
      spec.onMalformedCredentialSelector
        ? () => spec.onMalformedCredentialSelector?.(pluginId)
        : undefined,
    );
    let session: Awaited<ReturnType<typeof openPluginProtocolSession>>;
    const constructStarted = performance.now();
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
            if (!recoveringStopDeadline) registration?.quarantine(failure.message);
            throw failure;
          }
          registration?.dispose();
        },
      });
      const confinement = "confinement" in spawned ? spawned.confinement : spawned.containerConfinement;
      if (confinement !== "unconfined") {
        log.debug({ pluginId, stage: "protocol-construct", elapsedMs: Math.round(performance.now() - constructStarted) },
          "confined plugin child startup");
      }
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
    } else if (!session.construction.lifecycleHooks.includes("stop")) hooklessInstances.add(session.instance);
    if (("confinement" in spawned ? spawned.confinement : spawned.containerConfinement) === "unconfined") {
      const { instance, stopForRetirement } = session;
      // The stop still settles only with the confirmed exit, so the end is as sure as after an answered stop.
      instance.stop = () => stopForRetirement(() => { endedAtStopLimit.add(instance); });
    }
    const recovery = "deadlineRecovery" in spawned ? spawned.deadlineRecovery : undefined;
    if (recovery) {
      let initialStop: Promise<void> | undefined;
      let retryRelease = false;
      let unverified: PluginChildTerminationUnverifiedError | undefined;
      const verify = async () => {
        try {
          await recovery.retryRelease();
          registration?.dispose();
        } catch (cause) {
          throw new PluginChildTerminationUnverifiedError(pluginId, { cause });
        }
      };
      mxcRetirements.set(session.instance, {
        get recovering() { return recoveringStopDeadline; },
        stop: () => {
          if (unverified) return Promise.reject(unverified);
          if (retryRelease) return verify();
          if (!initialStop) {
            initialStop = session.stopForRetirement(() => {
              recoveringStopDeadline = true;
              recovery.begin();
            }).catch((error: unknown) => {
              retryRelease = recoveringStopDeadline;
              throw error;
            });
          }
          return initialStop;
        },
        quarantine: (cause) => {
          unverified ??= new PluginChildTerminationUnverifiedError(pluginId, { cause });
          recovery.quarantine();
          registration?.quarantine(unverified.message);
          return unverified;
        },
      });
    }
    return session.instance;
  };
  if (spec.prepareMxcChild || (spec.launch.kind === "entry" && windowsExtensionPlatformCandidate())) nativeFactories.add(factory);
  return factory;
}

const nativeFactories = new WeakSet<RuntimePluginFactory>();
const nativeInstances = new WeakSet<RuntimePlugin>();
/** Ordinary children with no stop hook: only the host's own termination steps run in their stop. */
const hooklessInstances = new WeakSet<RuntimePlugin>();
/** Children outside a container whose stop call reached its limit; their settled stop means that the host ended them. */
const endedAtStopLimit = new WeakSet<RuntimePlugin>();
const mxcRetirements = new WeakMap<RuntimePlugin, {
  readonly recovering: boolean;
  stop(): Promise<void>;
  quarantine(cause: unknown): PluginChildTerminationUnverifiedError;
}>();

export function wasEndedAtStopLimit(instance: RuntimePlugin): boolean {
  return endedAtStopLimit.has(instance);
}

export function getMxcPluginRetirement(instance: RuntimePlugin) {
  return mxcRetirements.get(instance);
}

/** Include the holder setup, construction and disposal budget for native factories. */
export function pluginFactoryDeadlineMs(factory: RuntimePluginFactory, fallbackMs: number): number {
  if (nativeFactories.has(factory)) return Math.max(fallbackMs, nativePluginChildFactoryBudgetMs());
  return fallbackMs;
}

/** The runtime's stop budget for one instance: a native child's stop includes the owned process's disposal deadline, and a
 * hookless child's the steps that end it. A shorter budget would quarantine a child the host is still ending. */
export function pluginStopBudgetMs(instance: RuntimePlugin, fallbackMs: number): number {
  if (nativeInstances.has(instance)) return Math.max(fallbackMs, nativePluginChildStopBudgetMs());
  return hooklessInstances.has(instance) ? Math.max(fallbackMs, pluginChildTerminationBudgetMs()) : fallbackMs;
}
