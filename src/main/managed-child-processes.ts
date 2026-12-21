import { spawn, spawnSync, type ChildProcess, type ChildProcessByStdio, type SpawnOptions } from "node:child_process";
import { createInterface } from "node:readline";
import { type Readable, Writable } from "node:stream";
import { readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { parse, resolve, sep } from "node:path";
import { win32SystemBinary } from "../shared/windows-system-path.js";
import { findHostProgram } from "../shared/host-program-path.js";
import { parseProcStat } from "../lib/proc-stat.js";
import { runBoundedProbe } from "../lib/bounded-probe.js";
import { createLogger } from "../lib/logger.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { errorMessage } from "../shared/error-message.js";
import { raceWithAbort, sleep } from "../shared/abortable-deadline.js";
import { runWithCeiling } from "../tools/executor-ceiling.js";
import { createProcessGroupReaper, type ProcessGroupReaper } from "./process-group-reaper.js";

const log = createLogger("ave");
const PROCESS_TREE_KILL_TIMEOUT_MS = TOOL_TIMEOUT_POLICY.processTreeKillMs;
const DETACHED_PROCESS_GROUP_POLL_MS = TOOL_TIMEOUT_POLICY.processGroupPollMs;
const PROCESS_GROUP_RETENTION_WARNING_MS = TOOL_TIMEOUT_POLICY.processGroupRetentionWarningMs;

interface ManagedChildProcess {
  child: ChildProcess;
  label: string;
  killProcessGroup: boolean;
  requireProcessGroupReaper?: boolean;
  cooperativeStop?: () => void;
  processGroupId?: number;
  walk?: DescendantWalk;
  disposeTimer?: NodeJS.Timeout;
  groupForceTimer?: NodeJS.Timeout;
  disposalStartedAt?: number;
  retentionWarningEmitted?: boolean;
  retainedUntilExit?: boolean;
  exitObserved?: boolean;
  dispose: () => void;
  onSettled: () => void;
  onError: () => void;
}

const managedChildren = new Set<ManagedChildProcess>();
let processGroupReaper: ProcessGroupReaper | undefined;
const pendingTreeKills = new WeakMap<ChildProcess, Promise<void>>();
let managedChildProcessAdmissionSealed = false;

export function sealManagedChildProcessAdmission(reason: string): void {
  if (managedChildProcessAdmissionSealed) return;
  managedChildProcessAdmissionSealed = true;
  log.info({ reason }, "shutdown: sealed managed child process admission");
}

export function assertManagedChildProcessAdmissionOpen(label: string): void {
  if (!managedChildProcessAdmissionSealed) return;
  throw new Error(`[managed-child] refusing to spawn '${label}' after shutdown started`);
}

export interface TrackManagedChildProcessOptions {
  label?: string;
  killProcessGroup?: boolean;
  requireProcessGroupReaper?: boolean;
  cooperativeStop?: () => void;
}

const PROCESS_GROUP_LAUNCH_GATE = [
  'IFS= read -r release <&3 && [ -z "$release" ] || exit 0',
  "exec 3<&-",
  'exec "$@"',
].join("\n");

type LaunchBoundary = "before-registration" | "registration-written" | "acknowledged" | "released";

interface GatedLaunchOptions {
  label: string;
  onSpawn: (child: ChildProcess) => void;
  assertStillValid: () => void;
}

interface LaunchBoundaryTestHooks {
  reaper: ProcessGroupReaper;
  onBoundary: (boundary: LaunchBoundary, pgid: number) => void | Promise<void>;
}

export function spawnGatedManagedProcess(
  command: string,
  args: readonly string[],
  spawnOptions: SpawnOptions,
  options: GatedLaunchOptions,
): Promise<ChildProcess> {
  return spawnGatedProcess(command, args, spawnOptions, options);
}

export function _spawnGatedManagedProcessForTest(
  command: string,
  args: readonly string[],
  spawnOptions: SpawnOptions,
  options: GatedLaunchOptions,
  hooks: LaunchBoundaryTestHooks,
): Promise<ChildProcess> {
  return spawnGatedProcess(command, args, spawnOptions, options, hooks);
}

async function spawnGatedProcess(
  command: string,
  args: readonly string[],
  spawnOptions: SpawnOptions,
  { label, onSpawn, assertStillValid }: GatedLaunchOptions,
  hooks?: LaunchBoundaryTestHooks,
): Promise<ChildProcess> {
  if (process.platform === "win32") throw new Error("Process group launch gates require POSIX");
  const stdio = Array.isArray(spawnOptions.stdio) ? spawnOptions.stdio : Array(3).fill(spawnOptions.stdio);
  if (stdio[3] != null && stdio[3] !== "ignore") throw new Error("Process group launch gate requires fd 3");
  assertManagedChildProcessAdmissionOpen(label);
  const reaper = hooks?.reaper ?? hostDeathReaper();
  reaper.assertAvailable();
  const child = spawn("/bin/sh", ["-c", PROCESS_GROUP_LAUNCH_GATE, "launch-gate", command, ...args], {
    ...spawnOptions, shell: false, detached: true, stdio: [stdio[0], stdio[1], stdio[2], "pipe", ...stdio.slice(4)],
  });
  const release = child.stdio[3];
  const stopped = new AbortController();
  const onError = (error: Error): void => stopped.abort(error);
  const onExit = (): void => stopped.abort(new Error("Process group launch gate exited before release"));
  child.once("error", onError);
  child.once("exit", onExit);
  release?.on("error", onError);
  let tracked = false;
  try {
    onSpawn(child);
    const pgid = child.pid;
    if (pgid === undefined || !(release instanceof Writable)) throw new Error("Process group launch gate did not start");
    if (hooks) await hooks.onBoundary("before-registration", pgid);
    stopped.signal.throwIfAborted();
    trackChild(child, { label, killProcessGroup: true, requireProcessGroupReaper: true }, reaper);
    tracked = true;
    const acknowledgment = await runWithCeiling(
      (signal) => reaper.acknowledge(pgid, signal, hooks && (() => hooks.onBoundary("registration-written", pgid))),
      TOOL_TIMEOUT_POLICY.pluginFactoryMs, stopped.signal, label,
    );
    if (!acknowledgment.ok) throw acknowledgment.error;
    if (hooks) await hooks.onBoundary("acknowledged", pgid);
    assertManagedChildProcessAdmissionOpen(label);
    assertStillValid();
    acknowledgment.value();
    stopped.signal.throwIfAborted();
    // One newline is the release byte. EOF alone leaves read unsuccessful.
    await new Promise<void>((resolve, reject) => {
      release.write("\n", (error) => { if (error) reject(error); else resolve(); });
    });
    if (hooks) await hooks.onBoundary("released", pgid);
    return child;
  } catch (error) {
    if (tracked) void forceKillManagedChildProcess(child, "process group launch failed");
    throw error;
  } finally {
    release?.destroy();
    child.off("exit", onExit);
    if (tracked) child.off("error", onError);
  }
}

// Spawn and track together to preserve quit cleanup; detached POSIX children default to group-kill unless an external supervisor owns them.
export function spawnManaged(
  command: string,
  args: ReadonlyArray<string>,
  spawnOptions: SpawnOptions,
  trackOptions: TrackManagedChildProcessOptions = {},
  onSpawn?: (child: ChildProcess) => void,
): ChildProcess {
  const label = trackOptions.label ?? "child-process";
  assertManagedChildProcessAdmissionOpen(label);
  if (trackOptions.requireProcessGroupReaper) assertProcessGroupReaperAvailable();
  // ESLint-style guardrail: callers MUST go through this helper. Direct `spawn()` imports outside of `managed-child-processes.ts` should be flagged by a
  // future lint rule (`no-restricted-imports` allowlisting this module only).
  const child = spawn(command, args, { windowsHide: true, ...spawnOptions });
  onSpawn?.(child);
  const inferredGroupKill =
    spawnOptions.detached === true && process.platform !== "win32";
  trackChild(child, {
    ...trackOptions,
    killProcessGroup: trackOptions.killProcessGroup ?? inferredGroupKill,
  }, undefined, onSpawn !== undefined);
  return child;
}

export function trackManagedChildProcess(
  child: ChildProcess,
  options: TrackManagedChildProcessOptions = {},
): () => void {
  return trackChild(child, options);
}

/** Launch the relay's own entry within the Windows job it already holds. */
export function spawnInferenceRelayTarget(env: NodeJS.ProcessEnv): ChildProcessByStdio<Writable, Readable, null> {
  const entry = process.argv[1];
  if (entry === undefined) throw new Error("Inference target entry is missing");
  return spawnManaged(process.execPath, [...process.execArgv, entry], {
    env,
    stdio: ["pipe", "pipe", "ignore"],
    shell: false,
  }, { label: "memory-inference-relay-target" }) as ChildProcessByStdio<Writable, Readable, null>;
}

function trackChild(
  child: ChildProcess,
  options: TrackManagedChildProcessOptions,
  launchReaper?: ProcessGroupReaper,
  retainOnRegistrationFailure = false,
): () => void {
  if (typeof child.once !== "function" || typeof child.off !== "function") {
    return () => {};
  }

  const entry: ManagedChildProcess = {
    child,
    label: options.label ?? "child-process",
    killProcessGroup: options.killProcessGroup === true,
    requireProcessGroupReaper: options.requireProcessGroupReaper,
    cooperativeStop: options.cooperativeStop,
    processGroupId: resolveProcessGroupId(child, options),
    dispose: () => {},
    onSettled: () => {},
    onError: () => {},
  };

  // Only a process this host spawned goes to the reaper (below): a pid on any other object names nothing the host owns. `spawnfile` is set by
  // node:child_process on every process it starts.
  const reaperHeldGroup = typeof child.spawnfile === "string" ? entry.processGroupId : undefined;
  let releaseGroup: (() => void) | undefined;
  const dispose = (): void => disposeManagedChildProcess(entry, releaseGroup);
  const onSettled = (): void => {
    entry.exitObserved = true;
    if (entry.processGroupId === undefined && pendingTreeKills.has(child)) return;
    if (entry.processGroupId !== undefined && processExists(-entry.processGroupId)) {
      scheduleProcessGroupDisposal(entry);
      return;
    }
    entry.dispose();
  };
  const onError = (): void => {
    // A spawn failure has no live pid and will never emit a meaningful exit. Signal-delivery errors on an already spawned process are not termination
    // evidence; retain those children for the shutdown force-kill/drain sweep.
    if (typeof child.pid !== "number" || child.pid <= 0) entry.dispose();
  };
  entry.dispose = dispose;
  entry.onSettled = onSettled;
  entry.onError = onError;

  managedChildren.add(entry);
  child.once("exit", onSettled);
  child.once("close", onSettled);
  child.once("error", onError);
  // The quit sweep dies with the host, so a host killed by SIGKILL or a crash left the group reparented and running. The reaper also holds the
  // group and kills it when the host's end of its pipe closes. Disposal releases it: at once when the leader exits with no group left, and
  // otherwise on the disposal poll (processGroupPollMs, 1 s) that first sees the group gone. The one case the reaper could signal the wrong
  // group: the leader exited while descendants remained, the last of them exits, and within that poll interval the pgid is reused and the host
  // dies. A caller that acquired an exit waiter keeps its managed group entry if registration fails.
  if (reaperHeldGroup !== undefined) {
    try {
      const reaper = launchReaper ?? hostDeathReaper();
      reaper.retain(reaperHeldGroup);
      releaseGroup = () => reaper.release(reaperHeldGroup);
    } catch (error) {
      if (!retainOnRegistrationFailure) dispose();
      try {
        forceKillProcessTreeSync(entry);
      } catch (killError) {
        log.warn(
          { pid: child.pid ?? null, label: entry.label, err: errorMessage(killError) },
          "managed-child: failed to kill a child whose process group the reaper refused",
        );
      }
      throw error;
    }
  }
  if (managedChildProcessAdmissionSealed && isKillable(entry)) {
    if (entry.cooperativeStop || process.platform === "win32") {
      void forceKillManagedChildProcess(child, "registered after admission seal");
    } else {
      try {
        forceKillProcessTreeSync(entry);
        log.warn(
          { pid: child.pid ?? null, label: entry.label },
          "shutdown: force killed child registered after admission seal",
        );
      } catch (err) {
        log.warn(
          { pid: child.pid ?? null, label: entry.label, err: errorMessage(err) },
          "shutdown: failed to kill child registered after admission seal",
        );
      }
    }
  }
  return dispose;
}

// Failed admission still leaves a host-owned process. Keep it in cancellation/shutdown sweeps until death, independently of registration.
export function retainUnterminatedChildProcess(child: ChildProcess, label: string): void {
  if (child.exitCode != null || child.signalCode != null) return;
  const existing = [...managedChildren].find((entry) => entry.child === child);
  if (existing) {
    existing.retainedUntilExit = true;
    return;
  }
  const entry: ManagedChildProcess = {
    child, label, killProcessGroup: false, retainedUntilExit: true,
    dispose: () => disposeManagedChildProcess(entry),
    onSettled: () => { entry.exitObserved = true; entry.dispose(); },
    // A signal-delivery error is not death; the transport reports the error while this registration retains ownership.
    onError: () => {},
  };
  managedChildren.add(entry);
  child.once("exit", entry.onSettled);
  child.once("close", entry.onSettled);
  child.on("error", entry.onError);
}

function disposeManagedChildProcess(entry: ManagedChildProcess, releaseGroup?: () => void): void {
  const { child } = entry;
  if (entry.retainedUntilExit && !entry.exitObserved && child.exitCode == null && child.signalCode == null) return;
  const wasTracked = managedChildren.delete(entry);
  if (entry.disposeTimer) clearTimeout(entry.disposeTimer);
  if (entry.groupForceTimer) clearTimeout(entry.groupForceTimer);
  child.off("exit", entry.onSettled);
  child.off("close", entry.onSettled);
  child.off("error", entry.onError);
  if (wasTracked) releaseGroup?.();
}

export function getManagedChildProcessCount(): number {
  return managedChildren.size;
}

// Detached POSIX children lead their own process group; Windows and non-group-kill callers have no group ID.
function resolveProcessGroupId(
  child: ChildProcess,
  options: TrackManagedChildProcessOptions,
): number | undefined {
  if (options.killProcessGroup !== true) return undefined;
  if (process.platform === "win32") return undefined;
  if (typeof child.pid !== "number" || child.pid <= 1) return undefined;
  return child.pid;
}

// Emergency shutdown may be followed immediately by process exit. It cannot depend on another event-loop turn; ordinary cancellation uses the async path.
export function forceKillManagedChildProcesses(reason: string): number {
  let killed = 0;
  let directChildCount = 0;
  const treeKillDeadline = process.platform === "win32"
    ? Date.now() + TOOL_TIMEOUT_POLICY.windowsEmergencyProcessSweepMs
    : undefined;

  for (const entry of [...managedChildren]) {
    const { child, label, killProcessGroup } = entry;
    // Take over the exact pending probe. Never rediscover children through an exited root's PID.
    const walk = entry.walk;
    entry.walk = undefined;
    if (!isKillable(entry)) {
      walk?.runSync();
      entry.dispose();
      continue;
    }

    try {
      if (entry.cooperativeStop) {
        entry.cooperativeStop();
        continue;
      }
      const pid = child.pid;
      const remainingMs = treeKillDeadline === undefined ? undefined : Math.max(0, treeKillDeadline - Date.now());
      if (remainingMs === 0) {
        directChildCount += 1;
        child.kill("SIGKILL");
      } else {
        forceKillProcessTreeSync(entry, remainingMs, walk);
      }
      killed += 1;
      log.warn({ pid: pid ?? null, label, killProcessGroup, reason }, "shutdown: force killed managed child process");
    } catch (err) {
      // ESRCH = already dead = expected (silently dispose). EPERM = unkillable foreign uid = real problem (log error). Anything else = unknown filesystem/kernel state (log warn).
      const code = (err as NodeJS.ErrnoException).code;
      const logFields = {
        pid: child.pid ?? null,
        label,
        killProcessGroup,
        reason,
        code: code ?? null,
        err: errorMessage(err),
      };
      if (code === "ESRCH") {
        // Already gone — count it as effectively killed for accounting, do not pollute the warn channel.
        killed += 1;
      } else if (code === "EPERM") {
        log.error(logFields, "shutdown: managed child process force kill blocked by EPERM");
      } else {
        log.warn(logFields, "shutdown: managed child process force kill failed");
      }
    } finally {
      entry.dispose();
    }
  }

  if (directChildCount > 0) {
    log.warn({ reason, directChildCount }, "shutdown: managed child tree-kill budget exhausted");
  }
  return killed;
}

export interface ManagedChildDrainResult {
  killedCount: number;
  unresolvedCount: number;
}

// Force-kill remaining children but retain ownership until bounded exit/close waits finish, allowing confinement and disposable-HOME finalizers to run.
export async function forceKillAndDrainManagedChildProcesses(
  reason: string,
  timeoutMs = 1_000,
): Promise<ManagedChildDrainResult> {
  sealManagedChildProcessAdmission(reason);
  const targets = [...managedChildren];
  let killedCount = 0;

  const completions: Promise<void>[] = [];
  for (const entry of targets) {
    if (!managedChildren.has(entry)) continue;
    const { child, label, killProcessGroup } = entry;
    if (!isKillable(entry) && !pendingTreeKills.has(child)) {
      entry.dispose();
      continue;
    }
    const pid = child.pid;
    const finish = (): void => {
      if (process.platform === "win32" && !isKillable(entry)) entry.dispose();
      killedCount += 1;
      log.warn(
        { pid: pid ?? null, label, killProcessGroup, reason },
        "shutdown: force killed managed child process before drain",
      );
    };
    const handleError = (err: unknown): void => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") {
        killedCount += 1;
        entry.dispose();
      } else {
        const fields = {
          pid: child.pid ?? null,
          label,
          killProcessGroup,
          reason,
          code: code ?? null,
          err: errorMessage(err),
        };
        if (code === "EPERM") {
          log.error(fields, "shutdown: managed child process drain kill blocked by EPERM");
        } else {
          log.warn(fields, "shutdown: managed child process drain kill failed");
        }
      }
    };
    try {
      if (entry.cooperativeStop) {
        entry.cooperativeStop();
        continue;
      }
      const completion = forceKillProcessTree(child, entry);
      if (!completion) finish();
      else if (process.platform === "win32") completions.push(completion.then(finish, handleError));
      else {
        // Preserve POSIX target order. An exit during enumeration deferred its disposal.
        await completion.then(finish, handleError);
        if (entry.exitObserved && managedChildren.has(entry)) entry.onSettled();
      }
    } catch (err) {
      handleError(err);
    }
  }
  if (completions.length > 0) await Promise.all(completions);

  const pending = (): ManagedChildProcess[] =>
    targets.filter((entry) => managedChildren.has(entry));
  if (pending().length > 0) {
    await new Promise<void>((resolve) => {
      const startedAt = Date.now();
      const poll = (): void => {
        if (pending().length === 0 || Date.now() - startedAt >= timeoutMs) {
          resolve();
          return;
        }
        setTimeout(poll, 10);
      };
      poll();
    });
  }

  const unresolved = pending();
  if (unresolved.length > 0) {
    log.warn(
      {
        timeoutMs,
        reason,
        unresolved: unresolved.map((entry) => ({
          pid: entry.child.pid ?? null,
          label: entry.label,
        })),
      },
      "shutdown: managed child drain deadline expired",
    );
  }
  for (const entry of unresolved) {
    if (entry.cooperativeStop) entry.dispose();
  }
  return { killedCount, unresolvedCount: unresolved.length };
}

/** The owner refused a release: no receipt covers the handle, or something beneath it still lacks a verdict. */
export class ManagedExitUnconfirmedError extends Error {
  constructor() {
    super("Managed exit was not confirmed.");
    this.name = "ManagedExitUnconfirmedError";
  }
}

const RECEIPT = Symbol("managed exit receipt");
/** Owner-issued only after confirmed whole-tree exit: POSIX group gone, Windows job empty, or every swept PID gone. */
export type ConfirmedExit = { readonly [RECEIPT]: "confirmed" };
/** Owner-issued when a Windows relay settles: main's best-effort evidence, weaker than a confirmed exit. */
export type RelayBestEffortExit = { readonly [RECEIPT]: "relay-best-effort" };
type ExitReceipt = ConfirmedExit | RelayBestEffortExit;
type ExitEvidence = ExitReceipt[typeof RECEIPT];

const RESOURCES = Symbol("managed child resources");
/** Opaque handle to what children acquired under it hold. Only the owner releases it. */
export type ManagedResources = { readonly [RESOURCES]: true };

type PathToRemove = { readonly path: string; readonly recursive?: boolean };

interface ResourceState {
  readonly parent?: ResourceState;
  /** The only receipt kind that acquires under, or releases, this handle. */
  readonly evidence: ExitEvidence;
  /** Children in this subtree without an exit verdict. */
  pending: number;
  /** Advanced by every acquisition in this subtree; a receipt covers only the generation it saw. */
  generation: number;
  readonly steps: (() => unknown)[];
  readonly paths: PathToRemove[];
  released: boolean;
  /** Set before the first release step runs, so a record from inside a step is refused too. */
  inRelease: boolean;
  releasing?: Promise<void>;
}

const resourceStates = new WeakMap<ManagedResources, ResourceState>();
const exitReceipts = new WeakMap<ExitReceipt, ReadonlyMap<ResourceState, number>>();

function issuedState(resources: ManagedResources): ResourceState {
  const state = resourceStates.get(resources);
  if (!state) throw new Error("Managed resources were not issued by the owner.");
  return state;
}

function openState(resources: ManagedResources): ResourceState {
  const state = issuedState(resources);
  if (state.released) throw new Error("Managed resources were already released.");
  return state;
}

// A record during the release would be dropped with the handle instead of removed.
function recordableState(resources: ManagedResources): ResourceState {
  const state = openState(resources);
  if (state.inRelease) throw new Error("Managed resources are being released.");
  return state;
}

function lineage(state: ResourceState): ResourceState[] {
  const chain: ResourceState[] = [];
  for (let current: ResourceState | undefined = state; current; current = current.parent) chain.push(current);
  return chain;
}

function issueResources(evidence: ExitEvidence, parent?: ManagedResources): ManagedResources {
  const parentState = parent && openState(parent);
  if (parentState && parentState.evidence !== evidence) throw new Error("Managed resources cannot nest under a different exit evidence.");
  const resources: ManagedResources = Object.freeze({ [RESOURCES]: true });
  resourceStates.set(resources, { parent: parentState, evidence, pending: 0, generation: 0, steps: [], paths: [], released: false, inRelease: false });
  return resources;
}

/** A handle released only by a confirmed whole-tree exit beneath it. */
export function createManagedResources(parent?: ManagedResources): ManagedResources {
  return issueResources("confirmed", parent);
}

/** A handle for a Windows relay launch, released by the relay settling: main's best-effort baseline, never a confirmed exit. */
export function createManagedRelayResources(): ManagedResources {
  return issueResources("relay-best-effort");
}

/** Registering wrap modules hand their raw teardown to the owner; callers keep only the handle. */
export function recordManagedCleanup(resources: ManagedResources, ...steps: readonly ((() => unknown) | undefined)[]): void {
  recordableState(resources).steps.push(...steps.filter((step): step is () => unknown => step !== undefined));
}

// Folded paths recorded by handles not yet released. An ancestor's release does not release a descendant, so entries drop only on their own release.
const livePaths = new Map<ResourceState, string[]>();

function foldedPath(full: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? full.toLowerCase() : full;
}

function overlaps(left: string, right: string): boolean {
  const within = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
  return within(left, right) || within(right, left);
}

/** Refuses, at the record call, a path equal to, inside or containing one that another live handle recorded. */
export function recordManagedPaths(resources: ManagedResources, ...paths: readonly PathToRemove[]): void {
  // Each argument field is read once, resolved against the record-time cwd; fold, check and store use only this snapshot.
  const entries = paths.map(({ path, recursive }) => {
    if (typeof path !== "string" || path === "") throw new TypeError("Managed path must be a non-empty string.");
    if (recursive !== undefined && typeof recursive !== "boolean") throw new TypeError("Managed path recursive must be a boolean.");
    const full = resolve(path);
    if (foldedPath(full) === foldedPath(resolve()) || parse(full).root === full) {
      throw new TypeError("Managed path must not be the working directory or a filesystem root.");
    }
    return Object.freeze({ path: full, recursive: recursive ?? false });
  });
  const state = recordableState(resources);
  const folded = entries.map(entry => foldedPath(entry.path));
  const own = new Set(lineage(state));
  for (const [other, recorded] of livePaths) {
    // Only the owner sets lineage, when it mints a child from its parent handle; a record argument cannot claim one.
    if (other === state || own.has(other) || lineage(other).includes(state)) continue;
    const shared = folded.find(path => recorded.some(entry => overlaps(path, entry)));
    if (shared !== undefined) throw new Error(`Managed path ${shared} overlaps a path another live handle recorded.`);
  }
  if (folded.length === 0) return;
  state.paths.push(...entries);
  livePaths.set(state, [...livePaths.get(state) ?? [], ...folded]);
}

// Acquisition counts on the handle and every ancestor; the verdict's receipt is bound to the generations it saw.
function acquireManagedExit<Receipt extends ExitReceipt>(resources: ManagedResources | undefined, kind: Receipt[typeof RECEIPT]): () => Receipt {
  const state = resources && openState(resources);
  const chain = state ? lineage(state) : [];
  if (state && state.evidence !== kind) throw new Error("Managed resources do not accept this exit evidence.");
  for (const node of chain) {
    node.pending++;
    node.generation++;
  }
  let receipt: Receipt | undefined;
  return () => {
    if (receipt) return receipt;
    for (const node of chain) node.pending--;
    receipt = Object.freeze({ [RECEIPT]: kind }) as Receipt;
    exitReceipts.set(receipt, new Map(chain.map(node => [node, node.generation])));
    return receipt;
  };
}

function runRecordedRelease(state: ResourceState): Promise<void> {
  if (state.releasing) return state.releasing;
  // A release started from the handle's own synchronous first step, before `releasing` is assigned.
  if (state.inRelease) return Promise.reject(new Error("Managed resources are being released."));
  state.inRelease = true;
  state.releasing = (async () => {
    // Steps are independent: every one runs, and only the failed ones stay recorded for the next release.
    const failures: unknown[] = [];
    for (const step of state.steps.splice(0)) {
      try {
        // A synchronous step runs in the same turn, as before.
        const result = step();
        if (result instanceof Promise) await result;
      } catch (error) {
        failures.push(error);
        state.steps.push(step);
      }
    }
    for (const entry of state.paths.splice(0)) {
      try {
        await rm(entry.path, { force: true, recursive: entry.recursive ?? false });
      } catch (error) {
        failures.push(error);
        state.paths.push(entry);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Managed resource release failed.");
    state.released = true;
    livePaths.delete(state);
  })().finally(() => {
    state.inRelease = false;
    state.releasing = undefined;
  });
  return state.releasing;
}

/** Release with the receipt of a child acquired under this handle or an ancestor, once that node has no child without a verdict. */
export async function releaseManagedResources(resources: ManagedResources, receipt: ExitReceipt): Promise<void> {
  const state = issuedState(resources);
  if (state.released) return;
  const generations = exitReceipts.get(receipt);
  const covering = generations && lineage(state).find(node => generations.has(node));
  if (!covering || covering.evidence !== receipt[RECEIPT] || covering.generation !== generations.get(covering) || covering.pending !== 0) {
    throw new ManagedExitUnconfirmedError();
  }
  await runRecordedRelease(state);
}

/** The owner's never-spawned receipt, for a preparation failure: no child was ever acquired under this handle or beneath it. */
export async function abandonManagedLaunch(resources: ManagedResources): Promise<void> {
  const state = issuedState(resources);
  if (state.released) return;
  if (state.generation !== 0) throw new ManagedExitUnconfirmedError();
  await runRecordedRelease(state);
}

async function waitForManagedProcessGroupExit(child: ChildProcess, closed: Promise<unknown>, stopReason?: string): Promise<boolean> {
  const pid = child.pid;
  if (pid !== undefined && stopReason !== undefined) void forceKillManagedChildProcess(child, stopReason);
  const result = await runWithCeiling(async signal => {
    await raceWithAbort(closed, signal);
    while (pid !== undefined && processExists(-pid)) await sleep(TOOL_TIMEOUT_POLICY.processGroupExitPollMs, signal);
  }, PROCESS_TREE_KILL_TIMEOUT_MS, undefined, "managed process group termination");
  return result.ok;
}

export function observeManagedProcessGroup(child: ChildProcess, resources?: ManagedResources) {
  const recordExit = acquireManagedExit<ConfirmedExit>(resources, "confirmed");
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>(resolve => {
    child.once("close", (code, signal) => resolve({ code, signal }));
    child.once("error", error => {
      if (child.pid === undefined) resolve({ code: null, signal: null, error });
    });
  });
  return {
    wait: (signal?: AbortSignal) => raceWithAbort(closed, signal),
    confirmExit: async (stopReason?: string) => await waitForManagedProcessGroupExit(child, closed, stopReason) ? recordExit() : undefined,
  };
}

/** Observe the private stderr of a trusted relay that emits a verdict only after its target tree is gone. */
export function observeManagedWindowsRelayTreeExit(child: ChildProcess, resources: ManagedResources, receiptLine: string) {
  const recordExit = acquireManagedExit<ConfirmedExit>(resources, "confirmed");
  return new Promise<ConfirmedExit | undefined>(resolve => {
    let confirmed = false;
    const lines = child.stderr && createInterface({ input: child.stderr, crlfDelay: Infinity });
    lines?.on("line", line => { if (line === receiptLine) confirmed = true; });
    lines?.on("error", () => settle(false));
    const settle = (exited: boolean) => {
      lines?.close();
      child.off("close", onClose);
      child.off("error", onError);
      resolve(exited ? recordExit() : undefined);
    };
    const onClose = () => settle(confirmed);
    const onError = () => { if (child.pid === undefined) settle(true); };
    child.once("close", onClose);
    child.on("error", onError);
  });
}

// Relay settlement is main's Windows evidence, so it gets the weaker receipt kind. Native job-empty receipts are separate.
export function observeManagedWindowsRelayExit(child: ChildProcess, resources: ManagedResources): Promise<RelayBestEffortExit> {
  const recordExit = acquireManagedExit<RelayBestEffortExit>(resources, "relay-best-effort");
  return new Promise(resolve => {
    const onExit = (): void => {
      child.off("exit", onExit);
      child.off("close", onExit);
      child.off("error", onError);
      resolve(recordExit());
    };
    const onError = (): void => { if (child.pid === undefined) onExit(); };
    if (child.exitCode != null || child.signalCode != null) {
      onExit();
    } else {
      child.once("exit", onExit);
      child.once("close", onExit);
      child.on("error", onError);
    }
  });
}

// Await tree termination before releasing owned resources; cancellation has the same bounded tree-kill semantics as shutdown.
export function forceKillManagedChildProcess(child: ChildProcess, reason: string): void | Promise<void> {
  const pending = pendingTreeKills.get(child);
  const entry = [...managedChildren].find((candidate) => candidate.child === child);
  if (!pending && entry && !isKillable(entry)) {
    entry.dispose();
    return;
  }
  if (!pending && !entry && (child.exitCode != null || child.signalCode != null)) return;

  const handleError = (err: unknown): void => {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") {
      entry?.dispose();
    } else {
      log.warn({
        pid: child.pid ?? null,
        label: entry?.label ?? "untracked-child-process",
        reason,
        code: code ?? null,
        err: errorMessage(err),
      }, "managed-child: force kill failed");
    }
  };
  const finish = (): void => {
    if (entry && managedChildren.has(entry)) {
      if (entry.processGroupId !== undefined && processExists(-entry.processGroupId)) {
        // Signal delivery is not proof of termination, including EPERM failures. Keep the original group handle until disappearance is observed.
        scheduleProcessGroupDisposal(entry);
      } else if (process.platform !== "win32" || !isKillable(entry) || (child.pid ?? 0) <= 0) {
        entry.dispose();
      }
    }
  };
  try {
    if (entry?.cooperativeStop) {
      entry.cooperativeStop();
      return;
    }
    // Only tracked children are owned through shutdown; an untracked tree kill must not keep a short-lived process alive.
    const completion = pending ?? forceKillProcessTree(child, entry);
    if (completion) {
      // This public boundary always handles failures, including fire-and-forget transport callbacks. Awaiters observe completion without rejection leaks.
      const handled = completion.then(finish, (err: unknown) => { handleError(err); finish(); });
      return rememberTreeKill(child, handled);
    }
  } catch (err) {
    handleError(err);
  }
  finish();
}

function hostDeathReaper(): ProcessGroupReaper {
  processGroupReaper ??= createProcessGroupReaper(undefined, {
    onUnavailable: () => {
      for (const entry of managedChildren) {
        if (entry.requireProcessGroupReaper) void forceKillManagedChildProcess(entry.child, "process group reaper unavailable");
      }
    },
  });
  return processGroupReaper;
}

export function assertProcessGroupReaperAvailable(): void {
  hostDeathReaper().assertAvailable();
}

export function __resetManagedChildProcessesForTest(): void {
  for (const entry of [...managedChildren]) entry.dispose();
  managedChildren.clear();
  processGroupReaper?.shutdown();
  processGroupReaper = undefined;
  managedChildProcessAdmissionSealed = false;
  cachedPgrep = undefined;
}

function isKillable(entry: ManagedChildProcess): boolean {
  if (entry.processGroupId !== undefined && processExists(-entry.processGroupId)) return true;
  return entry.child.exitCode === null && entry.child.signalCode == null;
}

export function terminateManagedProcessGroup(child: ChildProcess, forceAfterMs: number): void {
  const entry = [...managedChildren].find((candidate) => candidate.child === child && candidate.processGroupId !== undefined);
  const pgid = entry?.processGroupId;
  if (!entry || pgid === undefined || entry.groupForceTimer) return;
  try {
    process.kill(-pgid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      entry.dispose();
      return;
    }
  }
  entry.groupForceTimer = setTimeout(() => {
    entry.groupForceTimer = undefined;
    void forceKillManagedChildProcess(child, "process group did not terminate");
  }, forceAfterMs);
  entry.groupForceTimer.unref();
}

function scheduleProcessGroupDisposal(entry: ManagedChildProcess): void {
  if (entry.disposeTimer) return;
  if (entry.disposalStartedAt === undefined) entry.disposalStartedAt = Date.now();

  const poll = (): void => {
    entry.disposeTimer = undefined;
    if (entry.processGroupId === undefined || !processExists(-entry.processGroupId)) {
      entry.dispose();
      return;
    }
    const elapsed = Date.now() - (entry.disposalStartedAt ?? Date.now());
    if (elapsed >= PROCESS_GROUP_RETENTION_WARNING_MS && !entry.retentionWarningEmitted) {
      // Root exit does not end the lifetime of its surviving descendants. Warn once while retaining cancellation and shutdown ownership.
      entry.retentionWarningEmitted = true;
      log.warn({
        label: entry.label,
        processGroupId: entry.processGroupId,
        elapsedMs: elapsed,
      }, "managed-child: process group remains live; retaining ownership");
    }
    entry.disposeTimer = setTimeout(poll, DETACHED_PROCESS_GROUP_POLL_MS);
    entry.disposeTimer.unref?.();
  };

  entry.disposeTimer = setTimeout(poll, DETACHED_PROCESS_GROUP_POLL_MS);
  entry.disposeTimer.unref?.();
}

// Only ESRCH proves a process is gone; permission and unexpected probe errors retain ownership.
function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== "ESRCH";
  }
}

export async function stopOrphanedManagedProcesses(pids: readonly number[], resources: ManagedResources): Promise<ConfirmedExit | undefined> {
  const recordExit = acquireManagedExit<ConfirmedExit>(resources, "confirmed");
  for (const pid of pids) {
    try { process.kill(pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
  const deadline = Date.now() + TOOL_TIMEOUT_POLICY.orphanProcessCleanupMs;
  while (pids.some(processExists)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return undefined;
    await sleep(Math.min(TOOL_TIMEOUT_POLICY.processGroupExitPollMs, remaining));
  }
  return recordExit();
}

const TASKKILL_PROCESS_NOT_FOUND = 128;

interface TreeKillResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  elapsedMs: number;
  budgetExceeded: boolean;
  targetGone: boolean;
}

function runWindowsTreeKill(child: ChildProcess, pid: number, holdEventLoop: boolean): Promise<TreeKillResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    let targetExited = child.exitCode != null || child.signalCode != null;
    const handleTargetExit = (): void => { targetExited = true; };
    child.once("exit", handleTargetExit);
    child.once("close", handleTargetExit);
    let timer: NodeJS.Timeout | undefined;
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null, budgetExceeded = false, targetGone = false): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", handleTargetExit);
      child.off("close", handleTargetExit);
      resolve({ exitCode, signal, elapsedMs: Date.now() - startedAt, budgetExceeded, targetGone });
    };
    try {
      const runner = spawn(win32SystemBinary("taskkill"), ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore", windowsHide: true, shell: false,
      });
      runner.once("error", () => finish(null, null));
      runner.once("exit", (code, signal) => finish(code, signal));
      timer = setTimeout(() => {
        const targetGone = targetExited || child.exitCode != null || child.signalCode != null || !processExists(pid);
        finish(null, "SIGKILL", true, targetGone);
        try { runner.kill("SIGKILL"); } catch { /* Still try the tree again. */ }
      }, TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs);
      if (!holdEventLoop) {
        runner.unref?.();
        timer.unref?.();
      }
    } catch {
      finish(null, null);
    }
  });
}

function forceKillProcessTree(child: ChildProcess, entry?: ManagedChildProcess): void | Promise<void> {
  const pending = pendingTreeKills.get(child);
  if (pending) return pending;
  const pid = child.pid;
  if (typeof pid !== "number" || pid <= 0) {
    child.kill("SIGKILL");
    return;
  }
  const completion = process.platform !== "win32" ? killPosixTree(child, pid, entry) : (async () => {
    const holdEventLoop = entry !== undefined;
    // No runtime Windows descendant snapshot is available. Retry the full tree before terminating the root, which would lose its ancestry information.
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (attempt > 1 && (child.exitCode != null || child.signalCode != null)) break;
      const result = await runWindowsTreeKill(child, pid, holdEventLoop);
      if (result.targetGone) {
        log.info({ targetPid: pid, attempt, elapsedMs: result.elapsedMs }, "managed-child: taskkill watchdog expired after the target exited");
        return;
      }
      if (result.exitCode === 0) return;
      // 128: the root is already gone, so no /T pass can reach its tree again.
      if (result.exitCode === TASKKILL_PROCESS_NOT_FOUND) break;
      log.warn({ targetPid: pid, attempt, ...result }, "managed-child: taskkill /T /F failed");
    }
    if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
  })();
  return rememberTreeKill(child, completion);
}

function rememberTreeKill(child: ChildProcess, completion: Promise<void>): Promise<void> {
  pendingTreeKills.set(child, completion);
  const release = (): void => {
    if (pendingTreeKills.get(child) === completion) pendingTreeKills.delete(child);
  };
  void completion.then(release, release);
  return completion;
}

function forceKillProcessTreeSync(
  { child, processGroupId }: ManagedChildProcess,
  windowsTimeoutMs: number = TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs,
  pending?: DescendantWalk,
): void {
  const pid = child.pid;

  if (processGroupId !== undefined) {
    process.kill(-processGroupId, "SIGKILL");
    return;
  }

  if (typeof pid !== "number" || pid <= 0) {
    child.kill("SIGKILL");
    return;
  }

  if (process.platform === "win32") {
    // One pass only, within the remaining emergency sweep budget.
    const startedAt = Date.now();
    const result = spawnSync(win32SystemBinary("taskkill"), ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore", windowsHide: true, shell: false,
      timeout: windowsTimeoutMs,
    });
    if (result.status === 0) return;
    log.warn({
      pid, exitCode: result.status ?? null, signal: result.signal ?? null,
      elapsedMs: Date.now() - startedAt,
      budgetExceeded: (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT",
    }, "managed-child: synchronous taskkill /T /F failed");
  } else {
    const walk = pending ?? new DescendantWalk(pid);
    walk.runSync(child);
  }

  if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
}

let cachedPgrep: { path: string | undefined; program: string | null } | undefined;

function resolvePgrep(): string | null {
  const path = process.env.PATH;
  if (!cachedPgrep?.program || cachedPgrep.path !== path) cachedPgrep = { path, program: findHostProgram("pgrep") };
  return cachedPgrep.program;
}

async function killPosixTree(child: ChildProcess, pid: number, entry?: ManagedChildProcess): Promise<void> {
  if (entry?.processGroupId !== undefined) {
    // A release or emergency sweep before dispatch retires this exact group handle.
    await Promise.resolve();
    if (managedChildren.has(entry)) process.kill(-entry.processGroupId, "SIGKILL");
    return;
  }
  const walk = new DescendantWalk(pid);
  if (entry) entry.walk = walk;
  const steps = walk.run(child);
  let step = steps.next();
  while (!step.done) {
    const probe = step.value;
    const output = "stat" in probe
      ? await readFile(probe.stat, "utf8").catch(() => null)
      : await runBoundedProbe(probe.program, probe.args, {
        timeout: PROCESS_TREE_KILL_TIMEOUT_MS, maxBytes: 1024 * 1024, env: probe.env,
      });
    if (entry && entry.walk !== walk) return;
    step = steps.next(output);
  }
  if (entry) entry.walk = undefined;
  if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
}

type TreeProbe = { stat: string } | { program: string; args: string[]; env?: NodeJS.ProcessEnv };
type TreeSteps<T> = Generator<TreeProbe, T, string | null>;
type ProcessIdentity = { ppid: number; start: string };

function* processIdentity(pid: number): TreeSteps<ProcessIdentity | undefined> {
  if (process.platform === "linux") {
    const stat = yield { stat: `/proc/${pid}/stat` };
    if (!stat?.startsWith(`${pid} (`)) return;
    try {
      const { ppid, starttime } = parseProcStat(pid, stat);
      return { ppid, start: String(starttime) };
    } catch {
      return;
    }
  }
  if (process.platform !== "darwin") return;
  const row = yield {
    program: "/bin/ps", args: ["-o", "pid=", "-o", "ppid=", "-o", "lstart=", "-p", String(pid)], env: { LC_ALL: "C", TZ: "UTC" },
  };
  const match = row?.trim().match(/^(\d+)\s+(\d+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})$/u);
  if (match && Number(match[1]) === pid) return { ppid: Number(match[2]), start: match[3] };
}

function probeTreeSync(probe: TreeProbe): string | null {
  try {
    if ("stat" in probe) return readFileSync(probe.stat, "utf8");
    const result = spawnSync(probe.program, probe.args, {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: PROCESS_TREE_KILL_TIMEOUT_MS, env: probe.env,
    });
    return result.status === 0 && !result.error ? result.stdout : null;
  } catch {
    return null;
  }
}

// Both drivers resume from the last verified edge. A takeover discards any in-flight probe.
class DescendantWalk {
  readonly #program = resolvePgrep();
  readonly #stack: number[];
  readonly #targets = new Map<number, string>();

  constructor(readonly root: number) {
    this.#stack = [root];
  }

  runSync(child?: ChildProcess): void {
    const steps = this.run(child);
    let step = steps.next();
    while (!step.done) step = steps.next(probeTreeSync(step.value));
  }

  *run(child?: ChildProcess): TreeSteps<void> {
    if (!this.#program) return;
    // Without a live root only previously identified descendants are eligible.
    while (child && this.#stack.length) {
      const index = this.#stack.length - 1;
      const parent = this.#stack[index];
      const output = yield { program: this.#program, args: ["-P", String(parent)] };
      for (const value of output?.split(/\s+/) ?? []) {
        const pid = Number(value);
        if (!/^\d+$/.test(value) || pid <= 1 || pid > 0x7fffffff || pid === process.pid || pid === this.root
          || this.#targets.has(pid)) continue;
        const identity = yield* processIdentity(pid);
        if (identity?.ppid !== parent) continue;
        // Check the parent after the child. A reused PID cannot confer ownership of its new subtree.
        if (parent === this.root) {
          if (child.exitCode != null || child.signalCode != null) break;
        } else if ((yield* processIdentity(parent))?.start !== this.#targets.get(parent)) break;
        this.#targets.set(pid, identity.start);
        this.#stack.push(pid);
      }
      // Keep the current parent available to a takeover until all its candidates have been checked.
      this.#stack.splice(index, 1);
    }
    for (const [pid, start] of [...this.#targets].reverse()) {
      const current = yield* processIdentity(pid);
      this.#targets.delete(pid);
      if (current?.start !== start) continue;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already exited or inaccessible.
      }
    }
  }
}
