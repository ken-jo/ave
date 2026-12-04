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
const Marker = z.object({
  owner: ProcessIdentity, runner: ProcessIdentity, executable: z.string().startsWith("/"),
  handle: BackgroundHandle.optional(),
  localPorts: LocalPorts.optional(),
  exitVerified: z.literal(true).optional(),
});

export function recordMxcBackgroundShell(
  staging: string, pid: number, executable: string, handle?: BackgroundShellHandle, localPorts?: SeatbeltLocalPortPolicy,
  host = currentMxcRuntimeHost(),
): void {
  const ownerStart = host.processStart(host.pid);
  const runnerStart = host.processStart(pid);
  if (!ownerStart || !runnerStart || !STAGING_NAME.test(basename(staging)) || dirname(staging) !== requireMxcContainerStartRoot(host)) {
    throw new Error("Container background owner could not be proved");
  }
  const marker = Marker.parse({ owner: { pid: host.pid, start: ownerStart }, runner: { pid, start: runnerStart },
    executable: realpathSync.native(executable), handle, localPorts });
  writeUtf8FileAtomicSync(join(staging, MARKER_NAME), JSON.stringify(marker), 0o600);
}

function privateOwned(path: string, type: "directory" | "file", host: MxcRuntimeHost): boolean {
  const stats = lstatSync(path);
  return (type === "directory" ? stats.isDirectory() : stats.isFile()) &&
    host.uid !== undefined && stats.uid === host.uid && (stats.mode & 0o077) === 0 && realpathSync.native(path) === path;
}

/** Restore the exact profile before boot can bind a protected listener. */
export async function restoreMxcBackgroundShellPortPolicies(host = currentMxcRuntimeHost()): Promise<void> {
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
    const { localPorts, exitVerified } = Marker.parse(JSON.parse(readFileSync(path, "utf8")));
    // A missing owner or supervisor cannot establish native workload exit.
    if (localPorts !== undefined && !exitVerified) retainSeatbeltLocalPortPolicy(localPorts);
  }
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
      const { owner, runner, executable, handle, exitVerified } = Marker.parse(JSON.parse(readFileSync(path, "utf8")));
      if (!exitVerified && (onlyVerifiedExits || mayStillBeLive(owner, host))) continue;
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
