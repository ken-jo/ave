import { homedir } from "node:os";
import { win32 as winPath } from "node:path";
import { createLogger } from "../lib/logger.js";
import { admitWindowsLookupPaths } from "../permissions/admitted-obligation.js";
import { baseAllowedDirectories } from "../permissions/base-allowed-directories.js";
import { assertPathRuntimeFolderBoundary } from "../permissions/os-sandbox.js";
import { savedWriteFolders } from "../permissions/saved-write-folders.js";
import { listAuthorizedWorkspaceRoots, registeredWorkspaceRoots } from "../permissions/workspace-authorized-roots.js";
import { errorMessage } from "../shared/error-message.js";
import { findHostProgram } from "../shared/host-program-path.js";
import { withLocalityDecision } from "../shared/local-path-io.js";
import { withWindowsRuntimePathFacts } from "../shared/windows-boot-path-facts.js";
import { WINDOWS_DRIVE_FIXED, windowsDriveType } from "../shared/windows-drive-type.js";
import { isWindowsPathAtOrUnder } from "../shared/windows-paths/containment.js";
import { classifyWindowsSpelling } from "../shared/windows-paths/spelling.js";

const log = createLogger("contained-path-runtime");

export interface ContainedPathRuntime {
  /** The program itself, links followed. Its folder is the one read root it adds. */
  readonly image: string;
  /** npm configuration files in that folder, which can hold registry tokens. */
  readonly denyRead: readonly string[];
}

/** The lexical and link-resolved spellings of each path. A local path that cannot be resolved is an error. */
function resolvedForms(paths: readonly string[]): string[] {
  const local = paths.filter(path => classifyWindowsSpelling(path).kind !== "share");
  const entries = admitWindowsLookupPaths(local, "mxc-launch");
  return local.flatMap(path => {
    const target = entries.get(path)?.target;
    if (target === undefined) throw new Error("A writable folder could not be resolved");
    return [winPath.normalize(path), target];
  });
}

/** Folders whose own files are the user's, not a program's. A program folder beneath one is fine. */
function userFolders(): string[] {
  const home = homedir();
  const { APPDATA, LOCALAPPDATA } = process.env;
  return [home, ...["Desktop", "Documents", "Downloads", "AppData", "AppData\\Local", "AppData\\Roaming"].map(name => winPath.join(home, name)),
    ...[APPDATA, LOCALAPPDATA].filter((path): path is string => path !== undefined && winPath.isAbsolute(path))];
}

function qualify(command: string, holderRoots: readonly string[], saved: readonly string[]): ContainedPathRuntime | undefined {
  // Ave's own PATH: a package can set the one its process receives.
  const found = findHostProgram(command, process.env, "win32");
  if (found === null || !/^[a-z]:\\/iu.test(found)) return undefined;
  const entry = admitWindowsLookupPaths([found], "mxc-launch").get(found);
  if (entry?.kind !== "file" || winPath.basename(entry.target).toLowerCase() !== `${command}.exe`) return undefined;
  const image = entry.target;
  if ([found, image].some(path => windowsDriveType(winPath.parse(path).root) !== WINDOWS_DRIVE_FIXED)) return undefined;
  const folder = winPath.dirname(image);
  if (folder === winPath.parse(folder).root) return undefined;
  if (resolvedForms(userFolders()).some(path => isWindowsPathAtOrUnder(path, folder))) return undefined;
  const writable = resolvedForms([...new Set([
    ...registeredWorkspaceRoots().map(root => root.path), ...listAuthorizedWorkspaceRoots(), ...baseAllowedDirectories(),
    ...saved, ...holderRoots,
  ])]);
  // The PATH spelling too: whoever writes beside a link chooses what it names.
  for (const path of new Set([folder, winPath.dirname(found)])) assertPathRuntimeFolderBoundary(path, writable);
  const configs = [".npmrc", "etc\\npmrc"].map(name => winPath.join(folder, name));
  const observed = admitWindowsLookupPaths(configs, "mxc-launch");
  return Object.freeze({ image, denyRead: Object.freeze(configs.filter(path => observed.get(path)?.kind !== "missing")) });
}

/**
 * Bare `node` or `bun` of an approved local extension, when no project, extension or container can write the program's
 * folder. Undefined leaves the start on the route every other external program takes.
 */
export async function resolveContainedPathRuntime(command: string, holderRoots: readonly string[]): Promise<ContainedPathRuntime | undefined> {
  if (process.platform !== "win32" || (command !== "node" && command !== "bun")) return undefined;
  try {
    const saved = await savedWriteFolders();
    return withWindowsRuntimePathFacts(() => withLocalityDecision(() => qualify(command, holderRoots, saved)));
  } catch (error) {
    log.warn("%s from PATH does not qualify for the container: %s", command, errorMessage(error));
    return undefined;
  }
}
