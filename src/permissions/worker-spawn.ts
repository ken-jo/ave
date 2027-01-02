import { AsyncLocalStorage } from "node:async_hooks";
// Workers talk to their plugin only over stdin/stdout/stderr (worker stdio control v1 or output-only); no platform allocates a socket, a port or a loopback channel for them. stdin EOF is the liveness signal in both modes.

import { errorMessage } from "../shared/error-message.js";
import { createLogger } from "../lib/logger.js";
import { registerWorkerOutputFlow } from "./worker-flow.js";
import { partitionPluginDirectoryReadPaths, type PluginDirectoryReadGrantSnapshot } from "./plugin-directory-read-grants.js";
import { PluginDirectoryReadGrantError, type PluginDirectoryReadGrant } from "./plugin-directory-read-grant-types.js";
import type { ChildProcess, StdioOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir } from "node:fs/promises";
import { lstatSync } from "node:fs";
import { resolve as pathResolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { stripVTControlCharacters, TextDecoder } from "node:util";

import { maskSensitiveData, redactHomePathsInText } from "../audit/dlp-filter.js";
import { aveHome } from "../shared/ave-home.js";
import { scrubDiagnosticSecrets } from "../shared/dlp.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import {
  PLUGIN_WORKER_STATE_DIR_NAME,
  withPluginRuntimeDirQueue,
} from "../plugins/plugin-storage-layout.js";
import type {
  PluginWorkerControl,
  PluginWorkerExitInfo,
  PluginWorkerExitReason,
  WorkerControlRequestHandler,
  WorkerControlRequestOptions,
} from "../plugins/public-contract.js";
import {
  openWorkerStdioControl,
  WorkerControlFailedError,
  type WorkerStdioControl,
} from "./worker-stdio-control.js";
import { buildSafeChildEnv } from "../tools/safe-env.js";
import { assertHostProgramNotRelative, resolveHostProgram } from "../shared/host-program-path.js";
import { assertMxcDescendantOutsideParent, type MxcConfinedChildSpawn } from "./confined-child.js";
import { assertConfiguredLauncherEnvironment } from "./launcher-environment.js";
import { DependencySealMismatchError, ManagedPythonUnverifiedError, MxcDescendantNestingError, MxcProcessCleanupError, MxcProcessContractError } from "./mxc-extension-errors.js";
import type { PluginManifestFields, PluginWorkerSpec } from "../plugins/public-contract.js";
import type { PosixDependencyWorker, WindowsDependencyWorker } from "./sealed-dependency-worker.js";
import { selectManagedPythonWorker, type ManagedPythonBinding } from "./managed-python-worker.js";
import { assertOutsideDependencyStore, isMxcExtensionBackendSelected, spawnMxcBundledHolder, type MxcBundledHolder } from "../sandbox/wrap-bundled-command.js";
import { liveMxcPluginChildHolder } from "./mxc-holder-lifetime.js";
import {
  assertManagedChildProcessAdmissionOpen,
  spawnManaged,
} from "../main/managed-child-processes.js";
import { terminateChildBestEffort } from "./child-termination.js";
import {
  assertExtensionStartAllowed,
  pluginGrantPathsBeyondOwnRoots,
} from "./os-sandbox.js";
import { extensionStartIdentity, workerStartKey, type ExtensionStartAuthority } from "./extension-start-consent.js";
import { platformHost } from "../main/platform-host.js";
import {
  markPluginWorkerWrapped,
  unmarkPluginWorkerWrapped,
} from "./sandbox-capability.js";

// Listener registered through SpawnedWorker.onStdout/`onStderr`.
export type WorkerOutputListener = (chunk: string) => void;

// The spec the HOST hands spawnWorker. The hostApi factory binds `pluginId` from the calling plugin instance; workerId/command/grant paths are declared by trusted first-party plugin code and reviewed at the HostApi effect boundary. `allowWritePaths` is the worker's filesystem write-jail; a requested state directory is added to it by the host.
export interface SpawnWorkerSpec {
  /** Host-set: the consent for this one start when nothing confines it. */
  readonly extensionStart?: ExtensionStartAuthority;
  // Owning plugin id — selects the `~/.ave/plugins/<pluginId>/` sandbox root.
  readonly pluginId: string;
  // Stable per-worker id — names the `workers/<workerId>/` state dir + the reviewer wrapped-registry key. Sanitized to a single safe path segment.
  readonly workerId: string;
  // The worker executable to spawn (absolute path or PATH-resolved name).
  readonly command: string;
  // Argv for the worker.
  readonly args?: readonly string[];
  // Extra env merged onto the secret-stripped base env.
  readonly env?: NodeJS.ProcessEnv;
  // Paths the worker may read in addition to write-granted paths. This is explicit by design: host code must declare trusted worker code/runtime paths instead of the spawn primitive inferring path grants from argv.
  readonly allowReadPaths?: readonly string[];
  // Paths the worker may write (its sandbox root etc.).
  readonly allowWritePaths?: readonly string[];
  // The declared control mode. Required; an unknown value refuses before anything is created.
  readonly control: PluginWorkerControl;
  // Host-allocated `<plugin root>/workers/<workerId>/`, a sibling of the plugin's data dir that the plugin process cannot write. Granted read/write to the worker and named in AVE_WORKER_STATE_DIR.
  readonly stateDirectory?: boolean;
  // The reads, among allowReadPaths, this worker may hold inside the protected read floor: its plugin's declared `hostDirectory` that pierces it. Set by the host from the plugin's reviewed declaration, never by the plugin. Absent, none.
  readonly floorPierces?: readonly string[];
}

// Names the worker's state directory in its environment.
export const WORKER_STATE_DIR_ENV = "AVE_WORKER_STATE_DIR";

const log = createLogger("worker-spawn");

const activeWrappedWorkerKeys = new Set<string>();
const workerExitWaiters = new Map<string, Promise<void>>();

export class WorkerAlreadyRunningError extends Error {
  readonly code = "worker-already-running";

  constructor(pluginId: string, workerId: string) {
    super(`[worker-spawn] worker ${pluginId}/${workerId} is already running or stopping`);
    this.name = "WorkerAlreadyRunningError";
  }
}

/** This worker cannot be launched in this form: its request is refused at every start. `reason` stays on the host. */
export class WorkerNotLaunchableError extends Error {
  readonly code = "worker-not-launchable";

  constructor(readonly reason: string, message = reason) {
    super(message);
    this.name = "WorkerNotLaunchableError";
  }
}

// Resolve after every worker of this plugin has definitively exited.
export async function waitForPluginWorkersStopped(pluginId: string): Promise<void> {
  const prefix = `${pluginId.length}:${pluginId}:`;
  await Promise.all([...workerExitWaiters].filter(([key]) => key.startsWith(prefix)).map(([, ended]) => ended));
}

function wrappedWorkerKey(pluginId: string, workerId: string): string {
  return `${pluginId.length}:${pluginId}:${workerId}`;
}

function reserveWrappedWorker(pluginId: string, workerId: string): (keepReserved?: boolean) => void {
  const key = wrappedWorkerKey(pluginId, workerId);
  if (activeWrappedWorkerKeys.has(key)) {
    throw new WorkerAlreadyRunningError(pluginId, workerId);
  }
  activeWrappedWorkerKeys.add(key);
  let resolveExit!: () => void;
  workerExitWaiters.set(key, new Promise<void>((resolve) => { resolveExit = resolve; }));
  let state: "active" | "unverified" | "released" = "active";
  // `keepReserved` ends the wait without freeing the identity: its termination is unverified.
  return (keepReserved = false) => {
    if (state === "released" || (state === "unverified" && keepReserved)) return;
    state = keepReserved ? "unverified" : "released";
    if (!keepReserved) activeWrappedWorkerKeys.delete(key);
    workerExitWaiters.delete(key);
    resolveExit();
  };
}

// Test-only reset for mocked children that do not emit a definitive exit.
export function __resetActiveWrappedWorkersForTest(): void {
  activeWrappedWorkerKeys.clear();
  workerExitWaiters.clear();
}

// The handle spawnWorker returns, discriminated by the spec's `control`. The host-side shape matches the public SpawnedPluginWorker.
interface SpawnedWorkerBase {
  // The child pid (undefined only if spawn produced no pid).
  readonly pid: number | undefined;
  // Stop the worker (stdin EOF, SIGTERM → SIGKILL after a grace period) + run cleanup.
  stop(): void;
  // Subscribe to worker stderr (utf-8).
  onStderr(listener: WorkerOutputListener): void;
  // Subscribe to worker EXIT (crash or normal). Fires once when the child process exits and its output streams drain — the consumer marks it dead and recovers (the handle owns lifecycle, so without it a crashed worker is undetectable).
  onExit(listener: (info: PluginWorkerExitInfo) => void): void;
}
export interface OutputOnlyWorker extends SpawnedWorkerBase {
  readonly control: "output-only-v1";
  // Subscribe to worker stdout (utf-8, trimmed-per-chunk false).
  onStdout(listener: WorkerOutputListener): void;
}
export interface StdioControlWorker extends SpawnedWorkerBase {
  readonly control: "stdio-control-v1";
  request(method: string, params?: unknown, options?: WorkerControlRequestOptions): Promise<unknown>;
  notify(method: string, params?: unknown): Promise<void>;
  onRequest(handler: WorkerControlRequestHandler): void;
  onNotification(listener: (method: string, params: unknown) => void): void;
}
export type SpawnedWorker = OutputOnlyWorker | StdioControlWorker;

const WORKER_CONTROLS: ReadonlySet<string> = new Set<PluginWorkerControl>(["stdio-control-v1", "output-only-v1"]);

const SAFE_WORKER_SEGMENT = /^[a-z0-9][a-z0-9._-]{0,127}$/;

// Validate an id as one unambiguous path/registry segment.
function safeSegment(id: string, kind: string): string {
  if (typeof id !== "string" || !SAFE_WORKER_SEGMENT.test(id)) {
    throw new Error(
      `[worker-spawn] invalid ${kind} '${String(id)}' ` +
        "(expected 1-128 lowercase characters matching [a-z0-9][a-z0-9._-]*)",
    );
  }
  return id;
}

// Create (or reuse) the host-owned state dir. A symlinked leaf or `workers/` parent is refused: the worker's write grant must land on the directory the host made.
async function prepareWorkerStateDirectory(pluginId: string, workerId: string): Promise<string> {
  const pluginRoot = pathResolve(aveHome(), "plugins", pluginId);
  const parent = pathResolve(pluginRoot, PLUGIN_WORKER_STATE_DIR_NAME);
  const dir = pathResolve(parent, workerId);
  const refuseLink = (path: string): void => {
    let isLink: boolean;
    try {
      isLink = lstatSync(path).isSymbolicLink();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (isLink) throw new Error(`[worker-spawn] refusing symlinked worker state directory: ${path}`);
  };
  await withPluginRuntimeDirQueue(pluginRoot, async () => {
    await mkdir(pluginRoot, { recursive: true, mode: 0o700 });
    // One component at a time, each checked before anything is created through it: a recursive mkdir would follow a
    // symlinked `workers/` and create the leaf wherever it points.
    for (const path of [parent, dir]) {
      refuseLink(path);
      try {
        await mkdir(path, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      refuseLink(path);
    }
    // `mkdir({recursive,mode})` only applies `mode` to dirs it creates.
    platformHost.chmodPrivate(dir, 0o700);
  });
  return dir;
}

// The worker's standard streams. stdin is the host's LIVENESS PIPE in both modes: the host ends it only on an orderly stop, so otherwise the only EOF a worker can read there is the OS closing the write end because the host process is gone — in every death mode, not only the graceful Quit that runs the managed-child force-kill sweep. A stdio-control worker also reads its frames there; an output-only worker reads nothing. A worker reparented by a crashed or killed host has no other signal that its owner left; with stdin `"ignore"` it lived on forever.
const WORKER_STDIO: StdioOptions = ["pipe", "pipe", "pipe"];

function definedEnv(env: NodeJS.ProcessEnv | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(env ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

// Spawn a plugin worker through its admitted host or holder route. A stdio-control worker resolves only after it answered the host's hello; otherwise it is stopped, its exit awaited, and the call rejects with WorkerControlFailedError.
const windowsWorkerParent = new AsyncLocalStorage<{
  readonly holder: MxcConfinedChildSpawn | undefined;
  readonly managedPython?: ManagedPythonBinding;
  readonly dependency?: WindowsDependencyWorker;
  readonly directoryReadGrants?: PluginDirectoryReadGrantSnapshot;
}>();

/** The caller is a plugin whose own process was made before a container was selected: its workers have none to join. */
const unconfinedPluginCall = new AsyncLocalStorage<true>();
export const runAsUnconfinedPlugin = <T>(call: () => T): T => unconfinedPluginCall.run(true, call);
export const isUnconfinedPluginCall = (): boolean => unconfinedPluginCall.getStore() === true;

/** Keep delegated starts bound to the calling incarnation across consent and preparation. */
export function runWithWindowsMxcWorkerParent<T>(holder: MxcConfinedChildSpawn | undefined, start: () => T,
  managedPython?: ManagedPythonBinding, directoryReadGrants?: PluginDirectoryReadGrantSnapshot, dependency?: WindowsDependencyWorker): T {
  return windowsWorkerParent.run({
    holder,
    ...(dependency === undefined ? {} : { dependency }),
    ...(managedPython !== undefined ? { managedPython } : {}),
    ...(directoryReadGrants !== undefined ? { directoryReadGrants } : {}),
  }, start);
}

/** Only launcher strings use the managed interpreter. A logical command gets its own binding at resolution. */
export function delegateWindowsWorker<T>(holder: MxcConfinedChildSpawn | undefined, worker: PluginWorkerSpec,
  start: (effective: PluginWorkerSpec) => T, managedPython?: ManagedPythonBinding, directoryReadGrants?: PluginDirectoryReadGrantSnapshot): T {
  if (typeof worker.command !== "string") {
    return runWithWindowsMxcWorkerParent(holder, () => start(worker), undefined, directoryReadGrants);
  }
  if (managedPython && !holder) throw new ManagedPythonUnverifiedError();
  const effective = selectManagedPythonWorker(worker, managedPython);
  return runWithWindowsMxcWorkerParent(holder, () => start(effective), managedPython, directoryReadGrants);
}

const posixWorkerDependency = new AsyncLocalStorage<PosixDependencyWorker>();

/** Hold a worker's request to what every route refuses at each start, with a container or without. */
function assertWorkerRequestLaunchable(plugin: string, worker: string, spec: PluginWorkerSpec): void {
  if (typeof spec.control !== "string" || !WORKER_CONTROLS.has(spec.control)) {
    throw new Error(
      `[worker-spawn] worker ${plugin}/${worker} declares control '${String(spec.control)}'; `
        + "expected \"stdio-control-v1\" or \"output-only-v1\"",
    );
  }
  // Windows environment names are case-insensitive, so any spelling of the name is the host's.
  const namesStateDir = (key: string): boolean =>
    process.platform === "win32" ? key.toUpperCase() === WORKER_STATE_DIR_ENV : key === WORKER_STATE_DIR_ENV;
  if (spec.env !== undefined && Object.keys(spec.env).some(namesStateDir)) {
    throw new Error(`[worker-spawn] worker ${plugin}/${worker} may not set ${WORKER_STATE_DIR_ENV}; the host names the state directory`);
  }
  if (typeof spec.command === "string") assertHostProgramNotRelative(spec.command);
  assertConfiguredLauncherEnvironment(definedEnv(spec.env));
}

/** Hold a worker's declared grants to the plugin's own roots and beside its live parent's writable ones. */
function assertWorkerGrantsLaunchable(plugin: string, worker: string, parent: MxcConfinedChildSpawn,
  spec: Pick<PluginWorkerSpec, "allowReadPaths" | "allowWritePaths">): void {
  const label = `[worker-spawn] worker:${plugin}:${worker}`;
  const read = spec.allowReadPaths ?? [];
  const write = spec.allowWritePaths ?? [];
  // Nothing inside another plugin's storage, nothing at or above a plugin root.
  const beyond = pluginGrantPathsBeyondOwnRoots(plugin, [...read, ...write]);
  if (beyond.length > 0) {
    throw new WorkerNotLaunchableError(`${label}: refusing a container grant beyond the plugin's own roots: ${[...new Set(beyond)].join(", ")}`);
  }
  // Sibling roots: nothing declared inside the parent's writable roots (its data directory included), nothing above them.
  try {
    assertMxcDescendantOutsideParent(parent, { read, write });
  } catch (error) {
    const message = `${label}: refusing a container grant that nests with its plugin's container process: ${errorMessage(error)}`;
    throw error instanceof MxcDescendantNestingError ? new WorkerNotLaunchableError(message) : new Error(message, { cause: error });
  }
}

/** Refuse before any question what the launch would refuse after it. Anything not known yet is left to the launch, which checks again. */
function refuseUnlaunchableWorker(pluginId: string, spec: PluginWorkerSpec): void {
  const plugin = safeSegment(pluginId, "pluginId");
  const worker = safeSegment(spec.workerId, "workerId");
  try {
    assertWorkerRequestLaunchable(plugin, worker, spec);
  } catch (error) {
    throw new WorkerNotLaunchableError(errorMessage(error));
  }
  if (!isMxcExtensionBackendSelected()) return;
  const parent = liveMxcPluginChildHolder(pluginId);
  const bound = process.platform === "win32" ? windowsWorkerParent.getStore() : undefined;
  if (parent === undefined || (bound !== undefined && bound.holder !== parent)) return;
  try {
    assertWorkerGrantsLaunchable(plugin, worker, parent, spec);
  } catch (error) {
    if (error instanceof WorkerNotLaunchableError) throw error;
  }
}

export async function withWorkerCommand<T>(pluginId: string, manifest: Pick<PluginManifestFields, "runtimeDependencies" | "requires">, spec: PluginWorkerSpec,
  start: (resolved: PluginWorkerSpec & { command: string }) => Promise<T>): Promise<T> {
  refuseUnlaunchableWorker(pluginId, spec);
  const command = spec.command;
  if (typeof command === "string") return start({ ...spec, command });
  const { resolveDependencyCommand } = await import("./sealed-dependency-worker.js");
  const binding = await resolveDependencyCommand(safeSegment(pluginId, "pluginId"), manifest, command);
  const launch = () => start({ ...spec, command: binding.pin.image });
  if ("verifyBeforeLaunch" in binding) {
    assertConfiguredLauncherEnvironment(definedEnv(spec.env));
    return posixWorkerDependency.run(binding, launch);
  }
  const parent = windowsWorkerParent.getStore();
  return runWithWindowsMxcWorkerParent(parent?.holder, launch, undefined, parent?.directoryReadGrants, binding);
}

export function assertApprovedDirectoryReadWorker(managedPython: ManagedPythonBinding | undefined): void {
  try {
    if (!managedPython) throw new ManagedPythonUnverifiedError();
    managedPython.assertCurrent();
  } catch (cause) {
    throw new PluginDirectoryReadGrantError("plugin-read-root-worker-ineligible", { cause });
  }
}

export function spawnWorker(spec: SpawnWorkerSpec & { readonly control: "output-only-v1" }): Promise<OutputOnlyWorker>;
export function spawnWorker(spec: SpawnWorkerSpec & { readonly control: "stdio-control-v1" }): Promise<StdioControlWorker>;
export function spawnWorker(spec: SpawnWorkerSpec): Promise<SpawnedWorker>;
export async function spawnWorker(spec: SpawnWorkerSpec): Promise<SpawnedWorker> {
  // A selected container backend carries the worker itself; its holder asserts the native entry. The legacy guard
  // refuses that plan, and the legacy gate reads off under it, so neither is consulted on this route.
  // Windows and macOS: the selection already names the platforms whose extensions run in containers.
  const contained = isMxcExtensionBackendSelected();
  // Check before preparation. Windows spends this worker's one-start consent at creation.
  const { extensionStart, ...facts } = spec;
  const start = { key: workerStartKey(spec.pluginId, spec.workerId), identity: extensionStartIdentity(facts), authority: extensionStart };
  const boundParent = process.platform === "win32" ? windowsWorkerParent.getStore() : undefined;
  const managedPython = boundParent?.managedPython;
  const dependency = windowsWorkerParent.getStore()?.dependency;
  if (dependency) {
    if (!contained || !boundParent?.holder || managedPython) throw new MxcProcessContractError("Expected a confined dependency worker");
    dependency.assertBound(spec.pluginId, spec.command);
  }
  const sealed = process.platform === "win32" ? undefined : posixWorkerDependency.getStore();
  if (sealed) {
    if (!contained) throw new MxcProcessContractError("Expected a confined dependency worker");
    sealed.assertBound(spec.pluginId, spec.command);
  }
  const directoryReadGrants = boundParent?.directoryReadGrants;
  const approvedReads = directoryReadGrants === undefined ? [] :
    partitionPluginDirectoryReadPaths(spec.allowReadPaths ?? [], spec.workerId, directoryReadGrants).approved;
  if (approvedReads.length > 0) {
    if (!contained || !boundParent?.holder) throw new PluginDirectoryReadGrantError("plugin-read-root-holder-unavailable");
    assertApprovedDirectoryReadWorker(managedPython);
  }
  if (managedPython && (!contained || !boundParent?.holder || spec.command !== managedPython.image)) {
    throw new ManagedPythonUnverifiedError();
  }
  if (process.platform === "win32" && !contained && (boundParent || liveMxcPluginChildHolder(spec.pluginId) !== undefined)) {
    throw new MxcProcessContractError("A container worker requires its container entry");
  }
  if (!contained) {
    assertExtensionStartAllowed({ holder: "worker", start: { ...start, spend: process.platform !== "win32" } });
  }
  const safePlugin = safeSegment(spec.pluginId, "pluginId");
  const safeWorker = safeSegment(spec.workerId, "workerId");
  assertWorkerRequestLaunchable(safePlugin, safeWorker, spec);
  const control = spec.control;
  const label = `worker:${safePlugin}:${safeWorker}`;
  const args = [...(spec.args ?? [])];
  let parent: MxcConfinedChildSpawn | undefined;
  if (contained) {
    // Taken before the first await, so this spawn cannot pick up a replacement incarnation. Row 2 refuses the start
    // once this parent is gone and ends the worker with it.
    parent = liveMxcPluginChildHolder(spec.pluginId);
    if (parent === undefined || (boundParent !== undefined && boundParent.holder !== parent)) {
      if (managedPython) throw new ManagedPythonUnverifiedError();
      throw new Error(`[worker-spawn] ${label}: refusing a container worker whose plugin has no live container process`);
    }
    // The holder's ownership roots repeat the worker's declared grants, so the host holds the declaration to its limits before
    // anything is created.
    assertWorkerGrantsLaunchable(safePlugin, safeWorker, parent, spec);
  }

  // Secret-stripped base env (Least Privilege), shared with other child process spawners so Windows runtime variables stay complete without forwarding provider/API-key secrets.
  const configuredEnv = definedEnv(spec.env);
  const baseEnv: NodeJS.ProcessEnv = buildSafeChildEnv(configuredEnv);
  const stateDir = spec.stateDirectory === true ? await prepareWorkerStateDirectory(safePlugin, safeWorker) : undefined;
  if (stateDir !== undefined) baseEnv[WORKER_STATE_DIR_ENV] = stateDir;

  if (parent !== undefined) {
    directoryReadGrants?.assertCurrent();
    return await spawnContainedWorker(spec, { plugin: safePlugin, worker: safeWorker }, control, label, args, stateDir, parent,
      reserveWrappedWorker(safePlugin, safeWorker),
      directoryReadGrants?.grants.filter(grant => approvedReads.includes(grant.canonicalPath)) ?? [], directoryReadGrants, sealed);
  }

  assertManagedChildProcessAdmissionOpen(`worker:${safePlugin}:${safeWorker}`);
  // A bare name resolves on PATH only, never in the inherited host cwd.
  const executable = resolveHostProgram(spec.command, baseEnv);
  if (process.platform === "darwin" || process.platform === "linux") assertOutsideDependencyStore([executable]);
  if (process.platform === "win32") {
    if (liveMxcPluginChildHolder(safePlugin) !== undefined) throw new MxcProcessContractError("A container worker requires its container entry");
    assertExtensionStartAllowed({ holder: "worker", start: { ...start, spend: true } });
  }
  const child = spawnManaged(executable, args, {
    stdio: WORKER_STDIO,
    shell: false,
    env: baseEnv,
  }, { label: `worker:${safePlugin}:${safeWorker}`, requireProcessGroupReaper: false });
  return await openHandle(child, control, label);
}

// What a handle observes of its process: a spawned child, or a contained holder's owned streams and verified end.
interface WorkerProcess {
  readonly pid?: number | undefined;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  completionDetail?(): string;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

// The container route: one holder per worker, with no account grant and no ACL holder. `exit` follows the holder's release; an
// unverified termination keeps the worker identity reserved, so it cannot be respawned.
async function spawnContainedWorker(
  spec: SpawnWorkerSpec,
  ids: { readonly plugin: string; readonly worker: string },
  control: PluginWorkerControl,
  label: string,
  args: readonly string[],
  stateDir: string | undefined,
  parent: MxcConfinedChildSpawn,
  releaseWorkerReservation: (keepReserved?: boolean) => void,
  approvedDirectoryReads: readonly PluginDirectoryReadGrant[],
  directoryReadGrants?: PluginDirectoryReadGrantSnapshot,
  posixDependency?: PosixDependencyWorker,
): Promise<SpawnedWorker> {
  const holderEnv = { ...definedEnv(spec.env), ...(stateDir !== undefined ? { [WORKER_STATE_DIR_ENV]: stateDir } : {}) };
  const stateGrant = stateDir !== undefined ? [stateDir] : [];
  let holder: MxcBundledHolder;
  let released: Promise<void> | undefined;
  const { managedPython, dependency } = (process.platform === "win32" ? windowsWorkerParent.getStore() : undefined) ?? {};
  try {
    holder = await spawnMxcBundledHolder({
      ...(managedPython !== undefined ? { managedPython } : {}),
      ...(dependency === undefined ? {} : { dependency }),
      ...(posixDependency ? { posixDependency } : {}),
      label,
      command: spec.command,
      args,
      baseEnv: buildSafeChildEnv(holderEnv),
      holderEnv,
      allowRead: [...stateGrant, ...(spec.allowReadPaths ?? [])],
      allowWrite: [...stateGrant, ...(spec.allowWritePaths ?? [])],
      ownedReadRoots: (spec.allowReadPaths ?? []).filter(path => !approvedDirectoryReads.some(grant => grant.canonicalPath === path)),
      ...(directoryReadGrants === undefined ? {} : {
        approvedDirectoryReads,
        assertDirectoryReadAuthorityCurrent: directoryReadGrants.assertCurrent,
      }),
      egressOwner: { kind: "worker", role: "worker", pluginId: spec.pluginId, instanceId: spec.workerId },
      workerTransport: control,
      parent,
      ...(parent.confinement === "windows-mxc" ? { onLifetimeRegistered: proof => { released = proof; } } : {}),
      ...(spec.floorPierces !== undefined ? { floorPierces: spec.floorPierces } : {}),
    });
  } catch (error) {
    const unverified = error instanceof MxcProcessCleanupError;
    releaseWorkerReservation(unverified);
    if (unverified) void released?.then(() => releaseWorkerReservation());
    if (unverified && posixDependency) {
      // Gate and lifetime cleanup each wrap the original refusal first. Keep quarantine above,
      // then report only the original seal refusal to the plugin.
      let refusal: unknown = error;
      while (refusal instanceof MxcProcessCleanupError) {
        refusal = refusal.cause instanceof AggregateError ? refusal.cause.errors[0] : refusal.cause;
      }
      if (refusal instanceof DependencySealMismatchError) throw refusal;
    }
    throw error;
  }
  const events = new EventEmitter();
  let exitCode: number | null = null;
  let workloadResult: { exitCode: number; timedOut: boolean } | undefined;
  let cleanupUnverified = false;
  let ended = false;
  let finishing: Promise<void> | undefined;
  const observed = holder.process.completion.then((result) => { workloadResult = result; }, () => {});
  const finish = (): Promise<void> => finishing ??= holder.release().then(async () => {
    await Promise.race([observed, new Promise<void>((resolve) => setImmediate(resolve))]);
    unmarkPluginWorkerWrapped(ids.plugin, ids.worker);
    ended = true;
    exitCode = workloadResult?.exitCode ?? 1;
    releaseWorkerReservation();
    events.emit("exit", exitCode, null);
  }, (error: unknown) => {
    cleanupUnverified = true;
    unmarkPluginWorkerWrapped(ids.plugin, ids.worker);
    releaseWorkerReservation(true);
    if (holder.confinement === "windows-mxc") {
      // Verified parent release covers every registered worker lifetime. Finish
      // the worker adapter's staging cleanup after a late proof.
      void parent.released?.then(() => {
        releaseWorkerReservation();
        return holder.release();
      }).catch((cleanupError: unknown) => {
        log.warn(`[worker-spawn] ${label}: worker release failed: ${errorMessage(cleanupError)}`);
      });
    }
    ended = true;
    exitCode = workloadResult?.exitCode ?? null;
    events.emit("exit", exitCode, null);
    log.error(`[worker-spawn] ${label}: contained termination is unverified; respawn refused until restart: ${errorMessage(error)}`);
  });
  void observed.then(finish);
  const owned: WorkerProcess = {
    pid: holder.process.id,
    stdin: holder.process.stdin,
    stdout: holder.process.stdout,
    stderr: holder.process.stderr,
    get exitCode() { return ended ? exitCode : null; },
    signalCode: null,
    completionDetail: () => [
      `exitCode=${workloadResult?.exitCode ?? "unknown"}`,
      workloadResult?.timedOut ? "supervisorTimedOut=true" : undefined,
      cleanupUnverified ? "cleanupUnverified=true" : undefined,
    ].filter(Boolean).join(" "),
    once: (event: "exit" | "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void) => events.once(event, listener),
  };
  const handle = await openHandle(owned, control, label, owned, () => { void finish(); });
  // Only an admitted holder with a ready worker can provide reviewer confinement evidence.
  if (finishing === undefined) markPluginWorkerWrapped(ids.plugin, ids.worker);
  return handle;
}

const PRE_HELLO_STDERR_BYTES = 16 * 1024;
const PRE_HELLO_DETAIL_BYTES = 4 * 1024;

export function sanitizeWorkerDiagnostic(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: drop untrusted terminal controls before redaction.
  const plain = stripVTControlCharacters(text).replace(/\r\n/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "");
  return redactHomePathsInText(maskSensitiveData(scrubDiagnosticSecrets(plain), { pii: true }).masked).trim();
}

function renderPreHelloStderr(bytes: Buffer, truncated: boolean): string {
  // A credential assignment can start before the raw window and continue on a later line.
  if (truncated) return "[pre-hello stderr omitted: redaction context exceeded capture limit]";
  if (bytes.length === 0) return "[no pre-hello stderr]";
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return "[pre-hello stderr omitted: invalid UTF-8]";
  }
  const masked = sanitizeWorkerDiagnostic(decoded);
  if (!masked) return "[no pre-hello stderr text]";
  const rendered = Buffer.from(masked, "utf8");
  const omitted = "[earlier stderr omitted]\n";
  if (rendered.length <= PRE_HELLO_DETAIL_BYTES) return masked;
  const cutoff = rendered.length - PRE_HELLO_DETAIL_BYTES + omitted.length;
  if (rendered[cutoff - 1] === 0x0a) return omitted + rendered.subarray(cutoff).toString("utf8");
  const newline = rendered.indexOf(0x0a, cutoff);
  return newline === -1 ? omitted.trimEnd() : omitted + rendered.subarray(newline + 1).toString("utf8");
}

// Build the SpawnedWorker handle around a spawned child. A stdio-control worker must complete the hello first; when it does not, it is stopped and its exit awaited before the error surfaces, so no failed spawn leaves a process behind.
async function openHandle(
  child: WorkerProcess,
  control: PluginWorkerControl,
  label: string,
  io: { readonly stdin: Writable | null; readonly stdout: Readable | null } = child,
  terminate: () => void = () => terminateChildBestEffort(child as ChildProcess),
): Promise<SpawnedWorker> {
  const outputBacklogMax = 1024 * 1024;
  const outputBacklogEventMax = 256;
  let stopped = false;
  let endReason: PluginWorkerExitReason | undefined;
  let channel: WorkerStdioControl | undefined;
  let terminalExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let completed = false;
  let preHelloStderr: Buffer | undefined = control === "stdio-control-v1" ? Buffer.alloc(0) : undefined;
  let preHelloStderrTruncated = false;
  const stopOnce = (reason: PluginWorkerExitReason = "stopped"): void => {
    if (stopped || terminalExit) return;
    stopped = true;
    endReason ??= reason;
    channel?.close();
    terminate();
  };
  type OutputState = {
    listeners: WorkerOutputListener[];
    backlog: string[];
    bytes: number;
    overflowed: boolean;
  };
  const stdout: OutputState = { listeners: [], backlog: [], bytes: 0, overflowed: false };
  const stderr: OutputState = { listeners: [], backlog: [], bytes: 0, overflowed: false };
  let replayFailure: { error: unknown } | undefined;
  const captureOutput = (state: OutputState, chunk: Buffer): void => {
    if (replayFailure || state.overflowed) return;
    const text = chunk.toString("utf-8");
    if (state.listeners.length > 0) {
      for (const listener of state.listeners) {
        // A plugin listener that throws must not become an uncaught exception in the host.
        try {
          listener(text);
        } catch (error) {
          log.warn(`[worker-spawn] ${label}: an output listener threw: ${errorMessage(error)}`);
        }
      }
      return;
    }
    const bytes = text.length * 2;
    if (state.backlog.length >= outputBacklogEventMax || state.bytes + bytes > outputBacklogMax) {
      state.backlog = [];
      state.bytes = 0;
      state.overflowed = true;
      stopOnce("output-overflow");
      return;
    }
    state.backlog.push(text);
    state.bytes += bytes;
  };
  // A stdio-control worker's stdout belongs to its channel; only an output-only worker's is text.
  if (control === "output-only-v1") io.stdout?.on("data", (chunk: Buffer) => captureOutput(stdout, chunk));
  child.stderr?.on("data", (chunk: Buffer) => {
    if (preHelloStderr !== undefined && !preHelloStderrTruncated) {
      preHelloStderrTruncated = preHelloStderr.length + chunk.length > PRE_HELLO_STDERR_BYTES;
      preHelloStderr = preHelloStderrTruncated ? Buffer.alloc(0) : Buffer.concat([preHelloStderr, chunk]);
    }
    captureOutput(stderr, chunk);
  });

  const exitListeners: Array<(info: PluginWorkerExitInfo) => void> = [];
  const exitInfo = (): PluginWorkerExitInfo => ({ ...terminalExit!, reason: endReason ?? "exited" });
  const outputStreams = [...new Set([io.stdout, child.stderr].filter((stream): stream is Readable => stream !== null))];
  const drained = new Set(outputStreams.filter((stream) => stream.readableEnded || stream.closed));
  let resolveCompleted!: () => void;
  const completion = new Promise<void>((resolve) => { resolveCompleted = resolve; });
  const completeIfDrained = (): void => {
    if (completed || !terminalExit || drained.size !== outputStreams.length) return;
    completed = true;
    resolveCompleted();
    const info = exitInfo();
    for (const listener of exitListeners.splice(0)) listener(info);
  };
  for (const stream of outputStreams) {
    const markDrained = (): void => {
      drained.add(stream);
      completeIfDrained();
    };
    stream.once("end", markDrained);
    stream.once("close", markDrained);
  }
  const captureExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    // Record death immediately so stop cannot signal a reused pid while pipes drain.
    terminalExit ??= { code, signal };
    channel?.processEnded();
    completeIfDrained();
  };
  child.once("exit", captureExit);
  child.once("close", captureExit);
  if (child.exitCode !== null || child.signalCode !== null) {
    captureExit(child.exitCode, child.signalCode);
  }
  const subscribeOutput = (state: OutputState, name: string, listener: WorkerOutputListener): void => {
    if (replayFailure) throw replayFailure.error;
    if (state.overflowed) {
      throw new Error(`Worker ${name} exceeded the ${outputBacklogMax}-byte or ${outputBacklogEventMax}-event pre-listener buffer.`);
    }
    state.listeners.push(listener);
    const queued = state.backlog;
    state.backlog = [];
    state.bytes = 0;
    try {
      for (const chunk of queued) listener(chunk);
    } catch (error) {
      replayFailure = { error };
      for (const output of [stdout, stderr]) {
        output.backlog = [];
        output.bytes = 0;
        output.listeners = [];
      }
      stopOnce();
      throw error;
    }
  };

  // A worker that exits first leaves stdin without a reader. A late EPIPE on it is that pipe ending as designed, not a host fault, and must not surface as an unhandled 'error' on the host.
  io.stdin?.on("error", () => {});
  const base = {
    pid: child.pid,
    onStderr: (listener: WorkerOutputListener) => subscribeOutput(stderr, "stderr", listener),
    onExit(listener: (info: PluginWorkerExitInfo) => void): void {
      if (completed) listener(exitInfo());
      else exitListeners.push(listener);
    },
    stop(): void {
      // Keep the sandbox runtime/HOME ownership until definitive child termination. A TERM-ignoring worker is escalated without releasing its confinement.
      stopOnce();
    },
  };
  const outputPipes = [io.stdout, child.stderr].filter((stream): stream is Readable => stream !== null);
  const flowOf = (pauseControl?: () => void, resumeControl?: () => void) => ({
    pause: () => {
      if (terminalExit) return;
      if (pauseControl) pauseControl();
      for (const stream of outputPipes) if (stream !== io.stdout || !pauseControl) stream.pause();
    },
    resume: () => {
      if (resumeControl) resumeControl();
      for (const stream of outputPipes) if (stream !== io.stdout || !resumeControl) stream.resume();
    },
    end: (reason: "output-overflow") => stopOnce(reason),
  });
  if (control === "output-only-v1") {
    const handle: OutputOnlyWorker = {
      ...base,
      control,
      onStdout: (listener) => subscribeOutput(stdout, "stdout", listener),
    };
    registerWorkerOutputFlow(handle, flowOf());
    return handle;
  }
  try {
    if (!io.stdin || !io.stdout) {
      io.stdout?.resume();
      throw new WorkerControlFailedError("no stdin/stdout pipe to carry the control channel");
    }
    channel = await openWorkerStdioControl({
      stdin: io.stdin,
      stdout: io.stdout,
      helloMs: TOOL_TIMEOUT_POLICY.workerControlHelloMs,
      processCompleted: completion,
      onEnd: (reason) => stopOnce(reason),
    });
  } catch (error) {
    endReason ??= "control-violation";
    stopOnce("control-violation");
    // Surface the failure only once the process is gone, so a refused spawn leaves nothing running.
    await completion;
    const exit = child.completionDetail?.() ?? (terminalExit?.signal
      ? `signal=${terminalExit.signal}`
      : `exitCode=${terminalExit?.code ?? "unknown"}`);
    if (preHelloStderr === undefined) throw error;
    const detail = renderPreHelloStderr(preHelloStderr, preHelloStderrTruncated);
    const message = `[worker-spawn] ${label}: ${sanitizeWorkerDiagnostic(errorMessage(error))} (${exit}${stopped ? " stopRequested=true" : ""})\nstderr: ${detail}`;
    log.warn(message);
    throw new WorkerControlFailedError(message);
  }
  preHelloStderr = undefined;
  if (terminalExit) channel.processEnded();
  const opened = channel;
  const handle: StdioControlWorker = {
    ...base,
    control,
    request: (method, params, options) => opened.request(method, params, options),
    notify: (method, params) => opened.notify(method, params),
    onRequest: (handler) => opened.onRequest(handler),
    onNotification: (listener) => opened.onNotification(listener),
  };
  registerWorkerOutputFlow(handle, flowOf(() => opened.pauseInput(), () => opened.resumeInput()));
  return handle;
}
