import { spawn, type ChildProcess, type ChildProcessByStdio, type SpawnOptions } from "node:child_process";
import { createInterface } from "node:readline";
import { type Readable, Writable } from "node:stream";
import { rm } from "node:fs/promises";
import { parse, resolve, sep } from "node:path";
import { win32SystemBinary } from "../shared/windows-system-path.js";
import { createLogger } from "../lib/logger.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { errorMessage } from "../shared/error-message.js";
import { raceWithAbort, sleep } from "../shared/abortable-deadline.js";
import { runWithCeiling } from "../tools/executor-ceiling.js";
import { createProcessGroupReaper, type ProcessGroupReaper } from "./process-group-reaper.js";
import { spawnProcessSync } from "../shared/sync-process.js";
import { isSignalablePid, killChild, signalProcessGroup } from "../shared/process-signal.js";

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
  /** Explicit false keeps the group local. Omission registers it without requiring continued availability. */
  requireProcessGroupReaper?: boolean;
  cooperativeStop?: () => void;
}

const PROCESS_GROUP_LAUNCH_GATE = [
  'IFS= read -r ave_gate_release <&3 && [ -z "$ave_gate_release" ] || exit 0',
  // Wait for the watcher's parent to exit before exec. The watcher stays in the pinned group
  // without becoming a child of the outer bwrap, whose only child must be the inner bwrap.
  // In both subshells $$ still names the launch leader.
  "(",
  "  (",
  "    trap '' HUP INT TERM",
  "    IFS= read -r disarm <&3 && exit 0",
  '    kill -0 "$$" && kill -s KILL 0',
  "  ) </dev/null >/dev/null 2>&1 4>&- 5>&- 6>&- 7>&- 8>&- 9>&- &",
  ") || exit 1",
  "exec 3<&-",
  'exec "$@"',
].join("\n");

/** Names that a shell sets, drops or obeys itself. With xtrace in SHELLOPTS it would also print the command line. */
const LAUNCH_GATE_SHELL_NAMES = new Set([
  "BASH", "BASH_COMMAND", "BASH_EXECUTION_STRING", "BASH_SUBSHELL", "BASH_VERSINFO", "BASH_VERSION", "COMP_WORDBREAKS", "HISTCMD", "IFS",
  "LINENO", "OPTERR", "OPTIND", "POSIXLY_CORRECT", "PPID", "PS1", "PS2", "RANDOM", "SHELLOPTS",
]);

/** The gate is a shell: macOS strips `DYLD_*` from its environment, and it does not hand on names it cannot hold itself. */
export function launchGateKeepsEnvironment(env: NodeJS.ProcessEnv): boolean {
  return Object.keys(env).every((name) =>
    /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) && !LAUNCH_GATE_SHELL_NAMES.has(name) && !name.startsWith("DYLD_"));
}

/** Why the gate could not start its program, from the first line of its error output: bash and dash number their lines differently. */
export function launchGateFailure(stderr: string): string | undefined {
  return /^launch-gate: (?:(?:line )?\d+: )?(?:exec: )?(.+)/u.exec(stderr)?.[1]?.trim();
}

type LaunchBoundary = "before-registration" | "registration-written" | "acknowledged" | "released";

interface GatedLaunchOptions {
  label: string;
  onSpawn: (child: ChildProcess) => void;
  readonly verifyBeforeLaunch?: () => Promise<void>;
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
  { label, onSpawn, verifyBeforeLaunch, assertStillValid }: GatedLaunchOptions,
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
  const onError = (error: Error): void => {
    // A missing working folder fails the gate's own start. Name the program that was asked for, as a direct start does.
    error.message = error.message.replace(/^spawn \/bin\/sh /u, () => `spawn ${command} `);
    stopped.abort(error);
  };
  const onExit = (): void => stopped.abort(new Error("Process group launch gate exited before release"));
  child.once("error", onError);
  child.once("exit", onExit);
  release?.on("error", onError);
  let tracked = false;
  let released = false;
  try {
    onSpawn(child);
    const pgid = child.pid;
    // Node reports a failed start just after spawn returns.
    if (pgid === undefined && !stopped.signal.aborted) await new Promise<void>((resolve) => { child.once("error", () => resolve()); });
    stopped.signal.throwIfAborted();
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
    // Keep the group behind the gate during the hash, then recheck all synchronous authority before release.
    if (verifyBeforeLaunch) await verifyBeforeLaunch();
    assertManagedChildProcessAdmissionOpen(label);
    assertStillValid();
    acknowledgment.value();
    stopped.signal.throwIfAborted();
    // One newline is the release byte. EOF alone leaves read unsuccessful.
    await new Promise<void>((resolve, reject) => {
      release.write("\n", (error) => { if (error) reject(error); else resolve(); });
    });
    released = true;
    // The exec target closes fd 3. Its group-local watcher waits for disarm or host EOF.
    if (child.exitCode != null || child.signalCode != null) release.destroy();
    else child.once("exit", () => release.end("\n"));
    if (hooks) await hooks.onBoundary("released", pgid);
    return child;
  } catch (error) {
    if (tracked) void forceKillManagedChildProcess(child, "process group launch failed");
    throw error;
  } finally {
    if (!released) release?.destroy();
    child.off("exit", onExit);
    if (tracked) child.off("error", onError);
  }
}

// Own a private POSIX group from launch unless the caller requests a shared group or manages termination itself.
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
  const ownGroup = process.platform !== "win32" && spawnOptions.detached !== false
    && trackOptions.killProcessGroup !== false && !trackOptions.cooperativeStop;
  const child = spawn(command, args, { windowsHide: true, ...spawnOptions, ...(ownGroup ? { detached: true } : {}) });
  onSpawn?.(child);
  trackChild(child, {
    ...trackOptions,
    killProcessGroup: ownGroup,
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
    if (entry.groupForceTimer) clearTimeout(entry.groupForceTimer);
    releaseGroup?.();
    releaseGroup = undefined;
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
  // Registration lasts only through leader exit. Subsequent group probes are cleanup evidence only.
  if (reaperHeldGroup !== undefined && options.requireProcessGroupReaper !== false) {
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
  if (managedChildProcessAdmissionSealed && isOutstanding(entry)) {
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
    if (!isOutstanding(entry) || leaderExited(entry)) {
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
        killChild(child, "SIGKILL");
      } else {
        forceKillProcessTreeSync(entry, remainingMs);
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
    // Observed group absence also retires a queued cancellation before the ID can be reused.
    if (!isOutstanding(entry) && (entry.processGroupId !== undefined || !pendingTreeKills.has(child))) {
      entry.dispose();
      continue;
    }
    if (leaderExited(entry)) continue;
    const pid = child.pid;
    const finish = (): void => {
      if (leaderExited(entry)) return;
      if (process.platform === "win32" && !isOutstanding(entry)) entry.dispose();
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
        // Preserve POSIX target order. An exit during cancellation deferred its disposal.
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
  if (!pending && entry && !isOutstanding(entry)) {
    entry.dispose();
    return;
  }
  if (!pending && entry && leaderExited(entry)) return;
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
      } else if (process.platform !== "win32" || !isOutstanding(entry) || (child.pid ?? 0) <= 0) {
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
}

// Once the leader can have been reaped, even a successful group probe may refer to a replacement.
// Check the child synchronously at delivery, including after any queued cancellation.
function leaderExited(entry: ManagedChildProcess): boolean {
  return entry.processGroupId !== undefined &&
    (entry.exitObserved === true || entry.child.exitCode != null || entry.child.signalCode != null);
}

function isOutstanding(entry: ManagedChildProcess): boolean {
  if (entry.processGroupId !== undefined) return processExists(-entry.processGroupId);
  return entry.child.exitCode === null && entry.child.signalCode == null;
}

export function terminateManagedProcessGroup(child: ChildProcess, forceAfterMs: number): void {
  const entry = [...managedChildren].find((candidate) => candidate.child === child && candidate.processGroupId !== undefined);
  const pgid = entry?.processGroupId;
  if (!entry || pgid === undefined || entry.groupForceTimer || leaderExited(entry)) return;
  try {
    signalProcessGroup(pgid, "SIGTERM");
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
      // A surviving group blocks verified cleanup even if the leader has exited and signalling is no longer safe.
      entry.retentionWarningEmitted = true;
      log.warn({
        label: entry.label,
        processGroupId: entry.processGroupId,
        elapsedMs: elapsed,
      }, "managed-child: process group still present; cleanup unverified");
    }
    entry.disposeTimer = setTimeout(poll, DETACHED_PROCESS_GROUP_POLL_MS);
    entry.disposeTimer.unref?.();
  };

  entry.disposeTimer = setTimeout(poll, DETACHED_PROCESS_GROUP_POLL_MS);
  entry.disposeTimer.unref?.();
}

// Only ESRCH proves a process is gone; permission and unexpected probe errors retain ownership.
export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== "ESRCH";
  }
}

// A profile scan supplies no process handle. Its PIDs can only block release, never authorize a signal.
export function confirmOrphanedManagedProcessesExited(pids: readonly number[], resources: ManagedResources): ConfirmedExit | undefined {
  if (pids.some(processExists)) return undefined;
  return acquireManagedExit<ConfirmedExit>(resources, "confirmed")();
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
        try { killChild(runner, "SIGKILL"); } catch { /* Still try the tree again. */ }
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
  if (!isSignalablePid(pid)) return;
  const completion = process.platform !== "win32" ? killPosixTree(child, entry) : (async () => {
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
    if (child.exitCode == null && child.signalCode == null) killChild(child, "SIGKILL");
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
  entry: ManagedChildProcess,
  windowsTimeoutMs: number = TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs,
): void {
  const { child, processGroupId } = entry;
  const pid = child.pid;

  if (processGroupId !== undefined) {
    // A reaped leader can leave a reused group ID before its JS exit callback runs.
    // This window is narrower than when shutdown also signalled discovered PIDs.
    if (leaderExited(entry)) return;
    signalProcessGroup(processGroupId, "SIGKILL");
    return;
  }

  if (!isSignalablePid(pid)) return;

  if (process.platform === "win32") {
    // One pass only, within the remaining emergency sweep budget.
    const startedAt = Date.now();
    const result = spawnProcessSync(win32SystemBinary("taskkill"), ["/PID", String(pid), "/T", "/F"], { timeout: windowsTimeoutMs });
    if (result.status === 0) return;
    log.warn({
      pid, exitCode: result.status ?? null, signal: result.signal ?? null,
      elapsedMs: Date.now() - startedAt,
      budgetExceeded: (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT",
    }, "managed-child: synchronous taskkill /T /F failed");
  }

  if (child.exitCode == null && child.signalCode == null) killChild(child, "SIGKILL");
}

async function killPosixTree(child: ChildProcess, entry?: ManagedChildProcess): Promise<void> {
  // A release or emergency sweep before dispatch retires this exact target.
  await Promise.resolve();
  if (entry && (!managedChildren.has(entry) || leaderExited(entry))) return;
  if (entry?.processGroupId !== undefined) {
    signalProcessGroup(entry.processGroupId, "SIGKILL");
    return;
  }
  // Without an owned group only the direct child has a handle. A discovered PID can be reused before delivery.
  if (child.exitCode == null && child.signalCode == null) killChild(child, "SIGKILL");
}
