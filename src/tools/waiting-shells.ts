import type { SavedFileDenies } from "../permissions/rules/scoped-rule-matcher.js";
import { createLogger } from "../lib/logger.js";
import { isAppShutdownStarted } from "../main/app-state.js";
import { buildRuntimeAllowedDirectories } from "../permissions/allowed-directories.js";
import { createAveHomeBoundarySnapshot } from "../permissions/ave-home-boundary-snapshot.js";
import type { HostShellExecutionPlan } from "../permissions/host-shell-execution-plan.js";
import { getBuiltinShellReadPolicy } from "../permissions/os-sandbox.js";
import type { ConversationShellRouteSelection } from "../permissions/conversation-shell-route-store.js";
import { getHostShellExecutionPlan } from "../permissions/sandbox-capability.js";
import { deriveSandboxWritePaths } from "../permissions/sandbox-write-jail.js";
import { withSharedLookups } from "../shared/local-path-io.js";
import { getPolicyHome } from "../shared/policy-home.js";
import { createContainedShellLifecycle, type ContainedShellLifecycle } from "./contained-shell-lifecycle.js";
import { startWaitingPosixShell, type WaitingPosixShell } from "./mxc-posix-shell-launch.js";
import {
  bindPreparedShellExecutableReadPaths, disposePreparedShellInvocation, type PreparedShellInvocation, prepareShellInvocation,
  preparedShellCommand, preparedShellExecutableReadPaths, releaseShellHome, type ReservedShell,
} from "./prepared-shell-invocation.js";

const log = createLogger("waiting-shells");
/** For all open conversations together; a conversation has one at most. */
const MAX_WAITING_SHELLS = 2;
/**
 * Working out the rules keeps the main thread busy for some 50 ms, the first time for some 100. The request leaves first;
 * the work then follows at once, so that it is over before an answer's first text comes.
 */
const START_DELAY_MS = 30;

/** One waiting shell, from its request until its command's go or its end. A command that asks for approval holds its seat. */
interface Seat {
  readonly key: string;
  readonly cwd: string;
  readonly lifecycle: ContainedShellLifecycle;
  timer?: ReturnType<typeof setTimeout>;
  /** Owns the home until a command takes it. */
  prepared?: PreparedShellInvocation;
  ready?: Promise<WaitingPosixShell | undefined>;
  taken: boolean;
}

const seats = new Map<string, Seat>();
let tooHot = false;

export interface WaitingShellRequest {
  readonly sessionId: string;
  readonly cwd: string;
  readonly additionalDirectories: readonly string[];
  /** The route an ordinary command of this conversation would get now. */
  readonly route: () => ConversationShellRouteSelection | undefined;
  /** The saved rules for files such a command would get now. */
  readonly savedFileDenies?: () => Promise<SavedFileDenies | undefined> | undefined;
}

/** No shell waits through the computer's sleep, nor while the system calls its heat critical. */
export function bindWaitingShellPower(monitor: { on(event: "suspend" | "thermal-state-change", handler: (state?: unknown) => void): unknown }): void {
  monitor.on("suspend", () => endWaitingShells("sleep"));
  monitor.on("thermal-state-change", (state) => {
    tooHot = state === "critical";
    if (tooHot) endWaitingShells("heat");
  });
}

/** Whether a command under this plan runs in a macOS container with nothing to ask for it. */
function runsInMacContainer(plan: HostShellExecutionPlan): boolean {
  return plan.mode === "os-sandbox" && plan.substrate === "mxc" && plan.platform === "darwin" && !plan.requiresExplicitUserApproval;
}

function end(sessionId: string, seat: Seat, reason: string): void {
  if (seats.get(sessionId) !== seat) return;
  seats.delete(sessionId);
  log.debug({ reason }, "waiting shell ended");
  clearTimeout(seat.timer);
  // The home goes once nothing of the shell is left in it; a command that took the shell removes it itself.
  void seat.lifecycle.dispose().then(() => disposePreparedShellInvocation(seat.prepared));
}

/** End the conversation's waiting shell, if it has one: its turn is over, was stopped, or stands elsewhere now. */
export function endWaitingShell(sessionId: string, reason = "turn"): void {
  const seat = seats.get(sessionId);
  if (seat !== undefined) end(sessionId, seat, reason);
}

/** End every waiting shell: what they were started under has changed. */
export function endWaitingShells(reason: string): void {
  for (const sessionId of [...seats.keys()]) endWaitingShell(sessionId, reason);
}

/**
 * A model request of this conversation went out, and its turn may use the shell: have one shell wait inside the rules an
 * ordinary command would get. It holds no command and no authority; any failure here only costs the head start.
 */
export function keepShellWaiting(request: WaitingShellRequest): void {
  if (process.platform !== "darwin" || tooHot || isAppShutdownStarted()) return;
  const { sessionId, cwd } = request;
  const key = JSON.stringify([cwd, request.additionalDirectories]);
  const current = seats.get(sessionId);
  if (current !== undefined) {
    if (current.taken || (current.key === key && !current.lifecycle.signal.aborted)) return;
    end(sessionId, current, "folders");
  }
  if (seats.size >= MAX_WAITING_SHELLS) {
    log.debug({ reason: "limit" }, "no shell waits for the next command");
    return;
  }
  const seat: Seat = { key, cwd, lifecycle: createContainedShellLifecycle(), taken: false };
  seats.set(sessionId, seat);
  // A shell that dies while it waits frees its place.
  seat.lifecycle.onRevoke(() => end(sessionId, seat, "ended"));
  const failed = (error: unknown): undefined => {
    if (!seat.lifecycle.signal.aborted) log.debug({ err: error }, "no shell waits for the next command");
    end(sessionId, seat, "start");
    seat.lifecycle.revoke();
    return undefined;
  };
  seat.timer = setTimeout(() => {
    try {
      const selection = request.route();
      seat.lifecycle.onRevoke(() => selection?.release());
      selection?.invalidated.addEventListener("abort", () => end(sessionId, seat, "route"), { once: true });
      const plan = getHostShellExecutionPlan(undefined, "bash", { conversationRoute: selection });
      if (isAppShutdownStarted() || !runsInMacContainer(plan)) return end(sessionId, seat, "route");
      seat.prepared = prepareShellInvocation({ command: ":", executionCwd: cwd, resolvedCwd: cwd, plan });
      bindPreparedShellExecutableReadPaths(seat.prepared);
      seat.ready = start(request, seat.prepared, seat.lifecycle).then((shell) => ({
        ...shell,
        go(...args: Parameters<WaitingPosixShell["go"]>) {
          const run = shell.go(...args);
          // From the go on it is an ordinary running command.
          void run.granted.then(() => { if (seats.get(sessionId) === seat) seats.delete(sessionId); });
          return run;
        },
      }), failed);
    } catch (error) {
      failed(error);
    }
  }, START_DELAY_MS);
}

/** Let what came during the last stretch of work go first. */
const othersFirst = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

async function start(request: WaitingShellRequest, prepared: PreparedShellInvocation, lifecycle: ContainedShellLifecycle): Promise<WaitingPosixShell> {
  const { sessionId, cwd } = request;
  // Read before the first pause: a command that takes the shell there takes the preparation's home with it.
  const { homePath, environment, shell } = preparedShellCommand(prepared);
  if (homePath === undefined) throw new Error("Sandbox shell preparation has no owned HOME");
  const programReads = preparedShellExecutableReadPaths(prepared);
  await othersFirst();
  lifecycle.signal.throwIfAborted();
  const savedFileDenies = await request.savedFileDenies?.();
  lifecycle.signal.throwIfAborted();
  const allowedDirectories = [cwd, ...buildRuntimeAllowedDirectories(request.additionalDirectories, cwd)];
  const writePaths = [...deriveSandboxWritePaths({ allowedDirectories }, sessionId), homePath];
  const boundary = createAveHomeBoundarySnapshot(sessionId);
  const read = withSharedLookups(() => getBuiltinShellReadPolicy(
    [cwd, ...writePaths, ...programReads, shell.cmd], getPolicyHome(), homePath, boundary, "mxc",
  ));
  await othersFirst();
  lifecycle.signal.throwIfAborted();
  return boundary.run(() => startWaitingPosixShell({
    cwd, project: cwd, env: environment, allowRead: read.allowRead, allowWrite: writePaths, denyRead: read.denyRead, floorPierces: read.floorPierces,
    ownHome: homePath, ...(savedFileDenies === undefined ? {} : { savedFileDenies }),
  }, lifecycle));
}

/**
 * Hand the conversation's waiting shell and its home to an ordinary command in the same folder. Undefined: today's path, also
 * for a command that comes before its shell began to start, which then does not start at all.
 */
export function takeWaitingShell(sessionId: string | undefined, command: {
  readonly cwd: string; readonly plan: HostShellExecutionPlan; readonly background: boolean; readonly verified: boolean;
}): ReservedShell | undefined {
  if (process.platform !== "darwin") return undefined;
  const seat = sessionId === undefined ? undefined : seats.get(sessionId);
  const reason = seat === undefined ? "none" : seat.taken ? "taken" : command.background ? "background" : command.verified ? "verified"
    : !runsInMacContainer(command.plan) ? "route" : command.cwd !== seat.cwd ? "folder" : seat.ready === undefined ? "not started" : undefined;
  if (sessionId === undefined || reason !== undefined || seat?.prepared === undefined || seat.ready === undefined) {
    log.debug({ reason }, "command without a waiting shell");
    if (sessionId !== undefined && seat !== undefined && reason === "not started") end(sessionId, seat, reason);
    return undefined;
  }
  seat.taken = true;
  log.debug("command takes the waiting shell");
  const { ready, lifecycle } = seat;
  return { ...releaseShellHome(seat.prepared), ready, release: () => lifecycle.revoke() };
}
