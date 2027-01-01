import { type ChildProcessByStdio, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, promises as fs, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { createLogger } from "../lib/logger.js";
import { trackManagedChildProcess } from "../main/managed-child-processes.js";
import type { MxcLinuxShellPrograms } from "../permissions/mxc-linux-launch-readiness.js";
import {
  closeLinuxShellEnvironment, LINUX_SHELL_ENVIRONMENT_FAILED_CODE, LINUX_SHELL_READY_FD, linuxShellExtraDescriptors,
  writeLinuxShellEnvironment,
} from "../permissions/mxc-linux.js";
import { removeLinuxLauncherStateDir } from "../permissions/mxc-linux-raw-ip.js";
import { errorMessage } from "../shared/error-message.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { killChild, signalProcessGroup } from "../shared/process-signal.js";

const log = createLogger("linux-container-shell");

export interface LinuxContainerShellExit {
  readonly code: number | null;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly rejected: boolean;
  /** The command started (its ready byte arrived) and the launcher then failed: a failed run, never a refused start. */
  readonly runFailed: boolean;
  /** The contained shell could not load its environment, so the command never ran; `rejected` is set with it. */
  readonly environmentFailed: boolean;
  readonly cleanupUnverified: boolean;
  readonly cleanupNotice?: string;
}

/**
 * What the launcher itself recorded about a run, read from its diagnostic log. The log lives in the request's staging
 * folder under the runtime root, which the container cannot reach, so the command cannot write it. The command does
 * share stderr with the launcher, so a stderr error envelope is never evidence. The pinned launcher writes `Exit code: N`
 * with the command's status, or `Exit code: -1` and an `Error:` line when the launcher, not the command, ended the run.
 */
type LauncherOutcome = "exited" | "timed-out" | "refused" | "unrecorded";

export function launcherOutcomeFromLog(log: string): LauncherOutcome {
  // Each write is prefixed with a `[<seconds>] ` stamp, including writes in the middle of a line.
  const lines = log.replace(/\[\d+\] /gu, "").split("\n");
  const exit = lines.findLast(line => line.startsWith("Exit code: "));
  if (exit === undefined) return lines.some(line => line.trim() !== "") ? "refused" : "unrecorded";
  // The status may stand alone or be followed by the launcher's hexadecimal echo of it.
  if (/^Exit code: \d+(?: |$)/u.test(exit)) return "exited";
  if (!/^Exit code: -1(?: |$)/u.test(exit)) return "unrecorded";
  const error = lines.findLast(line => line.startsWith("Error: "));
  return error?.includes("script timed out") === true ? "timed-out" : "refused";
}

export function startMxcLinuxShell(
  programs: MxcLinuxShellPrograms,
  staged: {
    readonly requestPath: string; readonly requestSha256: string;
    /** The contained shell's environment script, a 0600 file beside the request. */
    readonly environmentPath: string; readonly environmentSha256: string;
  },
  timeoutMs: number,
  signal: AbortSignal,
  revoke: () => void,
  label: string,
  authorizeEnvironment?: (pid: number) => boolean,
) {
  signal.throwIfAborted();
  if (createHash("sha256").update(readFileSync(staged.requestPath)).digest("hex") !== staged.requestSha256) {
    throw new Error("Linux container request changed before launch");
  }
  // The environment travels on a descriptor, never as launcher arguments, which any local user can read. It is a
  // socket Ave writes and closes, not the staged file: the launcher's own shell inside the container keeps the
  // descriptor open for the whole run, and a file reached through its /proc entry could be reopened for writing.
  const bytes = readFileSync(staged.environmentPath);
  if (createHash("sha256").update(bytes).digest("hex") !== staged.environmentSha256) {
    throw new Error("Linux container environment changed before launch");
  }
  // A fresh, private log beside the staged request. The launcher appends to it, so an existing file is refused.
  const staging = dirname(staged.requestPath);
  const logPath = join(staging, "launcher.log");
  closeSync(openSync(logPath, "wx", 0o600));
  // Keep launcher temporaries under this invocation's private host staging. The launcher can create its network
  // state before starting the supervisor, so supervisor argv cannot account for every interrupted launch.
  const launcherTmp = join(staging, "launcher-tmp");
  mkdirSync(launcherTmp, { mode: 0o700 });
  const child = spawn(programs.launcher, ["--log-file", logPath, "--config", staged.requestPath], {
    env: { ...programs.env, TMPDIR: launcherTmp }, detached: true,
    stdio: ["ignore", "pipe", "pipe", ...linuxShellExtraDescriptors(), "pipe"],
  }) as ChildProcessByStdio<null, Readable, Readable>;
  let timeout = false;
  let cancelled = false;
  let escalator: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (escalator !== undefined || child.exitCode !== null || child.signalCode !== null) return;
    cancelled = !timeout;
    killChild(child, "SIGTERM");
    escalator = setTimeout(() => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
      try { signalProcessGroup(child.pid, "SIGKILL"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") killChild(child, "SIGKILL");
      }
    }, TOOL_TIMEOUT_POLICY.mxcLinuxShellStopMs);
    escalator.unref();
  };
  let watchdog = setTimeout(() => {
    timeout = true;
    revoke();
  }, (timeoutMs || TOOL_TIMEOUT_POLICY.shellDefaultMs) + TOOL_TIMEOUT_POLICY.mxcLinuxShellStopMs);
  watchdog.unref();
  signal.addEventListener("abort", stop, { once: true });
  let launchError = false;
  // Only the shell's bootstrap writes here, under the filter, once the environment loaded, just before the command.
  let started = false;
  let reportReady!: (ready: boolean) => void;
  const readiness = new Promise<boolean>((resolve) => { reportReady = resolve; });
  const ready = child.stdio[LINUX_SHELL_READY_FD] as Readable | null;
  ready?.on("data", () => {
    started = true;
    reportReady(true);
    if (timeoutMs === 0) clearTimeout(watchdog);
  });
  child.on("error", () => { launchError = true; });
  const closed = new Promise<number | null>(resolve => { child.once("close", resolve); });
  const completion = closed.then(async (code): Promise<LinuxContainerShellExit> => {
    reportReady(false);
    clearTimeout(watchdog);
    clearTimeout(escalator);
    signal.removeEventListener("abort", stop);
    const cleanup = new AbortController();
    const deadline = new Promise<never>((_, reject) => {
      watchdog = setTimeout(() => {
        const error = new Error("Linux launcher cleanup deadline expired");
        cleanup.abort(error);
        reject(error);
      }, TOOL_TIMEOUT_POLICY.mxcLinuxShellStopMs);
    });
    let launcherLog: string | undefined;
    let cleanupPath = launcherTmp;
    let cleanupUnverified = false;
    try {
      await Promise.race([deadline, (async () => {
        try {
          if (!launchError) launcherLog = await fs.readFile(logPath, { encoding: "utf8", signal: cleanup.signal });
        } finally {
          cleanup.signal.throwIfAborted();
          // A signal can stop the launcher before it removes its state. Discover it after close, in its own directory.
          for (const name of await fs.readdir(launcherTmp)) {
            // A late discovery must not start new removals after completion releases staging.
            cleanup.signal.throwIfAborted();
            cleanupPath = join(launcherTmp, name);
            await removeLinuxLauncherStateDir(cleanupPath, launcherTmp);
          }
        }
      })()]);
    } catch (error) {
      cleanupUnverified = true;
      log.warn("Linux launcher state cleanup could not be verified for %s: %s", cleanupPath, errorMessage(error));
    } finally {
      clearTimeout(watchdog);
    }
    const outcome = launchError ? "refused" : launcherOutcomeFromLog(launcherLog ?? "");
    const timedOut = timeout || outcome === "timed-out";
    // A run that ended by a signal has no launcher verdict, so it is never reported as a refused start.
    const refused = !timedOut && !cancelled && outcome === "refused" && (launchError || code !== null);
    // The bootstrap writes the ready byte just before the command, so an exit without it is never the command's:
    // the filter helper could not start the shell (126, 127), or the environment did not load (125).
    const neverRan = !started && !timedOut && !cancelled && outcome === "exited";
    const environmentFailed = neverRan && code === LINUX_SHELL_ENVIRONMENT_FAILED_CODE;
    return { code: code ?? -1, timedOut, cancelled: cancelled && !timedOut, cleanupUnverified,
      rejected: (refused && !started) || neverRan, runFailed: refused && started, environmentFailed };
  });
  trackManagedChildProcess(child, { label, killProcessGroup: true, cooperativeStop: stop });
  // The confined bootstrap blocks on this descriptor before it can run the command.
  if (authorizeEnvironment === undefined || (child.pid !== undefined && authorizeEnvironment(child.pid))) {
    writeLinuxShellEnvironment(child, bytes);
  } else if (child.pid !== undefined) {
    stop();
    // A bootstrap that inherited the socket can outlive the launcher. EOF releases its read without granting execution.
    closeLinuxShellEnvironment(child);
  }
  return { child, completion, readiness };
}
