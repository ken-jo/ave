import type { TerminalTypeTarget } from "../core-protocol/messages.js";
import { canonicalizePathForMatch } from "./sensitive-paths.js";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { win32 } from "node:path";
import { admitLocalPath, admitLocalRoute, decisionMemo, rethrowLocalityFailure, withLiveLookups, withLocalityDecision } from "../shared/local-path-io.js";
import { checkWindowsPinDirectory } from "../shared/windows-boot-path-facts.js";
import { acquireWindowsLaunchDirectory } from "../shared/windows-home-effect.js";
import { isPlainWindowsStampPath } from "../shared/windows-paths/spelling.js";
import { capturePosixDirectoryIdentity, sameShellWorkingDirectoryIdentity, type ShellWorkingDirectoryIdentity } from "./directory-identity.js";
import { MAX_SHELL_ANALYSIS_TOKENS } from "../shared/shell-analysis-limits.js";
import { inspectShellExecution, ShellExecutionError, type ShellExecutionFacts } from "../shared/shell-execution.js";
import { holdWindowsDirectory, type HeldWindowsDirectory } from "../shared/windows-path-facts.js";
import { admitWindowsLookupPaths, observeWindowsShellDirectories, windowsObligationsApply } from "./admitted-obligation.js";

export { sameShellWorkingDirectoryIdentity, type ShellWorkingDirectoryIdentity } from "./directory-identity.js";

// Capture the physical directory, refusing missing paths and inconsistent observations.
export function captureShellWorkingDirectoryIdentity(
  cwd: string,
  batch?: ReturnType<typeof admitWindowsLookupPaths>,
): ShellWorkingDirectoryIdentity | undefined {
  try {
    if (windowsObligationsApply()) {
      return withLocalityDecision(() => {
        const directory = (batch ?? admitWindowsLookupPaths([cwd], "pm-cwd-identity")).get(cwd);
        if (directory?.kind !== "dir" || !directory.followCapable || directory.identity === null) return undefined;
        return Object.freeze({
          realpath: directory.target,
          dev: BigInt(directory.identity.volumeSerial),
          ino: BigInt(directory.identity.fileId),
        });
      });
    }
    return capturePosixDirectoryIdentity(cwd);
  } catch (error) {
    rethrowLocalityFailure(error);
    return undefined;
  }
}

/** Check the sealed directory against the shell's latest marker and the physical directory. */
export function terminalDirectoryChange(target: Pick<TerminalTypeTarget,
  "tabId" | "cwd" | "physicalCwd" | "cwdDevice" | "cwdInode">, reportedCwd: string | null | undefined): string | undefined {
  if (reportedCwd !== target.cwd) return `terminal ${target.tabId} moved to another directory`;
  const identity = captureShellWorkingDirectoryIdentity(target.physicalCwd);
  if (!identity || canonicalizePathForMatch(identity.realpath) !== target.physicalCwd
    || identity.dev.toString() !== target.cwdDevice || identity.ino.toString() !== target.cwdInode) {
    return `terminal ${target.tabId}'s directory was replaced on disk`;
  }
  return undefined;
}

export function batchWindowsShellWorkingDirectories(command: string, cwd: string, facts: ShellExecutionFacts) {
  return withLocalityDecision(() => {
    const paths = new Set([cwd]);
    try {
      inspectShellExecution(command, cwd, facts, {
        path() {},
        command() {},
        observeDirectory(original, destination) {
          if (!original.split(/[\\/]/u).includes("..")) {
            paths.add(win32.normalize(original));
            paths.add(win32.normalize(destination));
          }
          return "unknown";
        },
      }, MAX_SHELL_ANALYSIS_TOKENS);
    } catch (error) {
      if (!(error instanceof ShellExecutionError)) throw error;
    }
    const batch = admitWindowsLookupPaths([...paths], "shell-cwd");
    const owner = {};
    decisionMemo<typeof batch>(owner).set("paths", batch);
    return {
      identity: captureShellWorkingDirectoryIdentity(cwd, batch),
      observeDirectory: (original: string, destination: string) => withLocalityDecision(() =>
        observeWindowsShellDirectories(original, destination, decisionMemo<typeof batch>(owner).get("paths"))),
    };
  });
}

export function matchesShellWorkingDirectoryIdentity(
  cwd: string,
  expected: ShellWorkingDirectoryIdentity,
): boolean {
  // The initial admission owns the expected object. Reopen the exact spelling from
  // the drive root on the process owner. Aliases still need full lookup admission.
  if (process.platform === "win32" && cwd === expected.realpath && isPlainWindowsStampPath(cwd)) {
    try {
      const current = checkWindowsPinDirectory(() => withLiveLookups(() => {
        const route = admitLocalRoute(cwd);
        if (route.followedLink || route.physical !== cwd) return undefined;
        const key = `0x${expected.dev.toString(16).padStart(16, "0")}:0x${expected.ino.toString(16).padStart(32, "0")}`;
        const directory = acquireWindowsLaunchDirectory(cwd, key);
        if (!directory) return undefined;
        try { return directory.matches(); }
        finally { directory.close(); }
      }));
      if (current !== undefined) return current;
    } catch (error) {
      rethrowLocalityFailure(error);
      return false;
    }
  }
  const actual = withLiveLookups(() => captureShellWorkingDirectoryIdentity(cwd));
  return actual !== undefined && sameShellWorkingDirectoryIdentity(actual, expected);
}


/** Windows: hold the approved directory and its ancestors against rename and delete. The child still opens its cwd by path, so this proves nothing inside the child. */
export async function pinShellWorkingDirectory(identity: ShellWorkingDirectoryIdentity, forSupervisor = false, signal?: AbortSignal): Promise<HeldWindowsDirectory | undefined> {
  const { pending } = withLocalityDecision(() => {
    admitLocalPath(identity.realpath);
    return { pending: holdWindowsDirectory(identity.realpath, forSupervisor, signal) };
  });
  const held = await pending;
  if (held === undefined) return undefined;
  const { facts } = held;
  if (!facts.directory || facts.volumeSerial === null || facts.fileId === null ||
    BigInt(facts.volumeSerial) !== identity.dev || BigInt(facts.fileId) !== identity.ino) {
    await held.release();
    return undefined;
  }
  return held;
}

/** Keep the approved directory object alive until the invocation finishes its launch. */
export function holdShellWorkingDirectory(cwd: string, identity: ShellWorkingDirectoryIdentity): (() => void) | undefined {
  if (process.platform === "win32") {
    return matchesShellWorkingDirectoryIdentity(cwd, identity) ? () => {} : undefined;
  }
  let fd: number | undefined;
  try {
    fd = openSync(identity.realpath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const opened = fstatSync(fd, { bigint: true });
    if (opened.isDirectory() && opened.dev === identity.dev && opened.ino === identity.ino &&
      matchesShellWorkingDirectoryIdentity(cwd, identity)) {
      const held = fd;
      fd = undefined;
      return () => closeSync(held);
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return undefined;
}
