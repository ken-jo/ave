import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { isMissingPathError, writeUtf8FileAtomicSync } from "../lib/atomic-file.js";
import { createLogger } from "../lib/logger.js";
import { isValidSessionId } from "../shared/session-id.js";
import type { BackgroundShellHandle, BackgroundShellRecovery } from "../shared/shell-tasks.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { UUID_PATTERN } from "../shared/uuid.js";
import { isSeatbeltWorkloadAbsent } from "./holder-label-sweep.js";
import { removeLinuxLauncherStateDir } from "./mxc-linux-raw-ip.js";
import { currentMxcRuntimeHost, establishMxcRuntimeRoot, mxcRuntimeRootFloorPath, requireMxcContainerStartRoot, type MxcRuntimeHost } from "./mxc-runtime-root.js";

import { retainSeatbeltLocalPortPolicy, type SeatbeltLocalPortPolicy } from "./seatbelt-local-ports.js";

const log = createLogger("mxc-background-shell-marker");
const MARKER_NAME = "background-owner.json";
const STAGING_NAME = /^shell-[a-zA-Z0-9]{6}$/u;
const ORPHAN_POLL_MS = 20;
const ProcessIdentity = z.object({ pid: z.number().int().min(2), start: z.string().min(1) });
const BackgroundHandle = z.object({ sessionId: z.custom<string>(isValidSessionId), shellId: z.string().regex(UUID_PATTERN) });
const Port = z.number().int().min(1).max(65_535);
const LocalPorts = z.object({ proxyPort: Port, reservedPorts: z.array(Port) })
  .refine(({ proxyPort, reservedPorts }) => reservedPorts.includes(proxyPort));
const Workload = ProcessIdentity.extend({ label: z.string().regex(/^dev\.ave\.holder\.shell\.[a-f0-9]{32}$/u) });
const Marker = z.object({
  owner: ProcessIdentity, runner: ProcessIdentity, executable: z.string().startsWith("/"),
  handle: BackgroundHandle.optional(),
  localPorts: LocalPorts.optional(),
  bootSession: z.string().regex(UUID_PATTERN).optional(),
  workload: Workload.optional(),
  exitVerified: z.literal(true).optional(),
});

export function newMxcShellWorkloadLabel(): string {
  return `dev.ave.holder.shell.${randomBytes(16).toString("hex")}`;
}

export function recordMxcBackgroundShell(
  staging: string, pid: number, executable: string, handle?: BackgroundShellHandle, localPorts?: SeatbeltLocalPortPolicy,
  workload?: { readonly pid: number; readonly label: string }, host = currentMxcRuntimeHost(),
): void {
  const ownerStart = host.processStart(host.pid);
  const runnerStart = host.processStart(pid);
  if (!ownerStart || !runnerStart || !STAGING_NAME.test(basename(staging)) || dirname(staging) !== requireMxcContainerStartRoot(host)) {
    throw new Error("Container background owner could not be proved");
  }
  const bootSession = host.darwinBootSession?.();
  const workloadStart = workload === undefined ? undefined : host.processStart(workload.pid);
  if (localPorts !== undefined && (!bootSession || workload === undefined || !workloadStart)) {
    throw new Error("Container background workload identity could not be proved");
  }
  const marker = Marker.parse({ owner: { pid: host.pid, start: ownerStart }, runner: { pid, start: runnerStart },
    executable: realpathSync.native(executable), handle, localPorts, bootSession: bootSession ?? undefined,
    workload: workload !== undefined && workloadStart ? { ...workload, start: workloadStart } : undefined });
  writeUtf8FileAtomicSync(join(staging, MARKER_NAME), JSON.stringify(marker), 0o600);
}

function privateOwned(path: string, type: "directory" | "file", host: MxcRuntimeHost): boolean {
  const stats = lstatSync(path);
  return (type === "directory" ? stats.isDirectory() : stats.isFile()) &&
    host.uid !== undefined && stats.uid === host.uid && (stats.mode & 0o077) === 0 && realpathSync.native(path) === path;
}

type ShellMarker = z.infer<typeof Marker>;
type WorkloadAbsent = (label: string) => Promise<boolean>;

async function isMacShellExitProved(marker: ShellMarker, host: MxcRuntimeHost, isAbsent: WorkloadAbsent): Promise<boolean> {
  if (marker.exitVerified) return true;
  const bootSession = host.darwinBootSession?.();
  if (marker.bootSession !== undefined && bootSession && marker.bootSession !== bootSession) return true;
  const { workload } = marker;
  // The leader can exit while a detached descendant still carries the same profile.
  return workload !== undefined && !mayStillBeLive(workload, host) && await isAbsent(workload.label);
}

interface RecoveredPolicy {
  readonly marker: ShellMarker;
  readonly release: () => void;
}
const recoveredPolicies = new Map<string, RecoveredPolicy>();
let recoveryPoll: ReturnType<typeof setTimeout> | undefined;

function releaseRecoveredPolicy(path: string): void {
  recoveredPolicies.get(path)?.release();
  recoveredPolicies.delete(path);
}

async function retireRecoveredPolicies(host: MxcRuntimeHost, isAbsent: WorkloadAbsent): Promise<void> {
  for (const [path, policy] of recoveredPolicies) {
    if (await isMacShellExitProved(policy.marker, host, isAbsent) && recoveredPolicies.get(path) === policy) {
      releaseRecoveredPolicy(path);
    }
  }
}

function schedulePolicyRecovery(host: MxcRuntimeHost, isAbsent: WorkloadAbsent): void {
  if (recoveryPoll !== undefined || recoveredPolicies.size === 0) return;
  recoveryPoll = setTimeout(() => {
    void retireRecoveredPolicies(host, isAbsent).catch((err: unknown) => {
      log.warn({ err }, "Recovered background shell exit could not be confirmed");
    }).finally(() => {
      recoveryPoll = undefined;
      schedulePolicyRecovery(host, isAbsent);
    });
  }, TOOL_TIMEOUT_POLICY.mxcMacPortPolicyRecoveryPollMs);
  recoveryPoll.unref();
}

/** Restore the exact profile before boot can bind a protected listener. */
export async function restoreMxcBackgroundShellPortPolicies(
  host = currentMxcRuntimeHost(), isAbsent = isSeatbeltWorkloadAbsent,
): Promise<void> {
  if (host.platform !== "darwin") return;
  const existing = mxcRuntimeRootFloorPath(host.cacheHome, host.platform);
  if (!lstatSync(existing, { throwIfNoEntry: false })) return;
  const root = establishMxcRuntimeRoot(host);
  for (const name of await readdir(root)) {
    if (!STAGING_NAME.test(name)) continue;
    const staging = join(root, name);
    const path = join(staging, MARKER_NAME);
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    if (!privateOwned(staging, "directory", host) || !privateOwned(path, "file", host)) {
      throw new Error("Container background owner marker is not private");
    }
    const marker = Marker.parse(JSON.parse(readFileSync(path, "utf8")));
    if (marker.localPorts === undefined || recoveredPolicies.has(path)) continue;
    if (!await isMacShellExitProved(marker, host, isAbsent)) {
      recoveredPolicies.set(path, { marker, release: retainSeatbeltLocalPortPolicy(marker.localPorts) });
    }
  }
  schedulePolicyRecovery(host, isAbsent);
}

function mayStillBeLive(identity: z.infer<typeof ProcessIdentity>, host: MxcRuntimeHost): boolean {
  if (!host.processExists(identity.pid)) return false;
  const start = host.processStart(identity.pid);
  return start === null || start === identity.start;
}

function linuxGroupMayStillBeLive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function verifyLinuxShellExit(
  staging: string, runner: z.infer<typeof ProcessIdentity>, executable: string, host: MxcRuntimeHost,
): Promise<void> {
  if (mayStillBeLive(runner, host)) {
    const proved = host.processStart(runner.pid) === runner.start &&
      readlinkSync(`/proc/${runner.pid}/exe`) === executable;
    if (!proved) throw new Error("Linux background launcher identity could not be confirmed");
    try { process.kill(-runner.pid, "SIGKILL"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    const deadline = Date.now() + TOOL_TIMEOUT_POLICY.processTreeKillMs;
    while (linuxGroupMayStillBeLive(runner.pid) && Date.now() < deadline) await sleep(ORPHAN_POLL_MS);
  }
  if (mayStillBeLive(runner, host) || linuxGroupMayStillBeLive(runner.pid)) {
    throw new Error("Linux background launcher group exit could not be confirmed");
  }
  const temporary = join(staging, "launcher-tmp");
  const names = await readdir(temporary).catch((error: unknown) => {
    if (isMissingPathError(error)) return [];
    throw error;
  });
  if (names.length > 0 && !privateOwned(temporary, "directory", host)) throw new Error("Container launcher state could not be proved");
  for (const child of names) await removeLinuxLauncherStateDir(join(temporary, child), temporary);
}

/** Quit keeps the marker until the saved tool result and checkpoints have been settled. */
export async function finishMxcBackgroundShell(staging: string, retainForRecovery: boolean): Promise<void> {
  if (retainForRecovery) {
    const path = join(staging, MARKER_NAME);
    const host = currentMxcRuntimeHost();
    if (!privateOwned(staging, "directory", host) || !privateOwned(path, "file", host)) {
      throw new Error("Container background owner marker is not private");
    }
    const marker = Marker.parse(JSON.parse(readFileSync(path, "utf8")));
    if (marker.handle !== undefined) {
      writeUtf8FileAtomicSync(path, JSON.stringify({ ...marker, exitVerified: true }), 0o600);
      return;
    }
  }
  await rm(staging, { recursive: true });
}

/** Retry only this host's recorded launch. A missing supervisor gives no proof of macOS workload exit. */
export async function retryMxcBackgroundShellStop(staging: string, retainForRecovery: boolean): Promise<boolean> {
  const host = currentMxcRuntimeHost();
  if (host.platform !== "linux") return false;
  const path = join(staging, MARKER_NAME);
  try {
    if (dirname(staging) !== requireMxcContainerStartRoot(host) || !STAGING_NAME.test(basename(staging)) ||
      !privateOwned(staging, "directory", host) || !privateOwned(path, "file", host)) return false;
    const { owner, runner, executable } = Marker.parse(JSON.parse(readFileSync(path, "utf8")));
    if (owner.pid !== host.pid || owner.start !== host.processStart(host.pid)) return false;
    await verifyLinuxShellExit(staging, runner, executable, host);
    await finishMxcBackgroundShell(staging, retainForRecovery);
    return true;
  } catch (error) {
    log.warn({ err: error }, "Background shell stop could not be confirmed");
    return false;
  }
}

/** Recover only shell staging with a recorded owner. An absent macOS supervisor cannot prove native workload exit. */
export async function sweepMxcBackgroundShells(
  host = currentMxcRuntimeHost(),
  publishRecovery?: (handle: BackgroundShellHandle, recovery: BackgroundShellRecovery) => Promise<void>,
  { onlyVerifiedExits = false }: { onlyVerifiedExits?: boolean } = {},
): Promise<void> {
  if (host.platform !== "darwin" && host.platform !== "linux") return;
  const existing = mxcRuntimeRootFloorPath(host.cacheHome, host.platform);
  if (!lstatSync(existing, { throwIfNoEntry: false })) return;
  establishMxcRuntimeRoot(host);
  const root = requireMxcContainerStartRoot(host);
  for (const name of await readdir(root)) {
    if (!STAGING_NAME.test(name)) continue;
    const staging = join(root, name);
    const path = join(staging, MARKER_NAME);
    try {
      if (!privateOwned(staging, "directory", host) || !privateOwned(path, "file", host)) continue;
      const marker = Marker.parse(JSON.parse(readFileSync(path, "utf8")));
      const { owner, runner, executable, handle } = marker;
      const exitVerified = marker.exitVerified || (host.platform === "darwin" &&
        await isMacShellExitProved(marker, host, isSeatbeltWorkloadAbsent));
      if (!exitVerified && (onlyVerifiedExits || mayStillBeLive(owner, host))) continue;
      if (exitVerified) releaseRecoveredPolicy(path);
      let recovery: BackgroundShellRecovery = exitVerified ? "exit-confirmed" : "exit-unverified";
      // An absent macOS supervisor cannot prove that its native workload is gone.
      if (!exitVerified && host.platform === "linux") {
        try {
          await verifyLinuxShellExit(staging, runner, executable, host);
          recovery = "exit-confirmed";
        } catch (err) {
          log.warn({ staging: name, err }, "Linux background shell recovery could not be confirmed");
        }
      }
      if (handle) {
        if (publishRecovery === undefined) continue;
        await publishRecovery(handle, recovery);
      }
      if (recovery === "exit-confirmed") await rm(staging, { recursive: true });
      else log.warn({ staging: name }, "Background shell recovery evidence retained");
    } catch (error) {
      if (!isMissingPathError(error) || lstatSync(path, { throwIfNoEntry: false })) {
        log.warn({ staging: name, err: error }, "Background shell recovery was not confirmed");
      }
    }
  }
}
