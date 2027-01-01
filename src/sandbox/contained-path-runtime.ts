import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { win32 as winPath } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { t } from "../i18n/index.js";
import { createLogger } from "../lib/logger.js";
import { admitWindowsLookupPaths } from "../permissions/admitted-obligation.js";
import { baseAllowedDirectories } from "../permissions/base-allowed-directories.js";
import { matchReadPatterns, type MxcMatchedFolder } from "../permissions/mxc-windows.js";
import { pathRuntimeFolderBoundary, userReadDeniesInside, userReadDenyOver } from "../permissions/os-sandbox.js";
import { savedWriteFolders } from "../permissions/saved-write-folders.js";
import { listAuthorizedWorkspaceRoots, registeredWorkspaceRoots } from "../permissions/workspace-authorized-roots.js";
import { errorMessage } from "../shared/error-message.js";
import { findHostProgram, findWindowsImage } from "../shared/host-program-path.js";
import { admitLocalRoute, withLocalityDecision, withSharedLookups } from "../shared/local-path-io.js";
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

const onFixedDrive = (path: string): boolean => windowsDriveType(winPath.parse(path).root) === WINDOWS_DRIVE_FIXED;

/** The lexical and link-resolved spellings of each path. A local path that cannot be resolved is an error, unless `fixedOnly`
 * and it is on no fixed drive: a program folder is always on one. */
function resolvedForms(paths: readonly string[], fixedOnly = false): string[] {
  const local = paths.filter(path => classifyWindowsSpelling(path).kind !== "share");
  const entries = admitWindowsLookupPaths(local, "mxc-launch");
  return local.flatMap(path => {
    const target = entries.get(path)?.target;
    if (target === undefined) {
      if (fixedOnly && !onFixedDrive(path)) return [];
      throw new Error("A writable folder could not be resolved");
    }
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

interface ReservedFolders {
  /** A program folder at or above one of these is no program's own folder. */
  readonly user: readonly string[];
  /** Refuses a folder that is protected, or that someone other than the program's installer can write. */
  readonly assertBoundary: (path: string) => void;
}

function reservedFolders(roots: readonly string[], saved: readonly string[], fixedOnly = false): ReservedFolders {
  return {
    user: resolvedForms(userFolders()),
    assertBoundary: pathRuntimeFolderBoundary(resolvedForms([...new Set([
      ...registeredWorkspaceRoots().map(root => root.path), ...listAuthorizedWorkspaceRoots(), ...baseAllowedDirectories(),
      ...saved, ...roots,
    ])], fixedOnly)),
  };
}

/** The program itself, links followed, when its folder is a program's own folder that no one else writes. */
function admitProgram(command: string, found: string, reserved: () => ReservedFolders): string | undefined {
  if (!/^[a-z]:\\/iu.test(found)) return undefined;
  const entry = admitWindowsLookupPaths([found], "mxc-launch").get(found);
  if (entry?.kind !== "file" || winPath.basename(entry.target).toLowerCase() !== `${command}.exe`) return undefined;
  const image = entry.target;
  if (![found, image].every(onFixedDrive)) return undefined;
  const folder = winPath.dirname(image);
  if (folder === winPath.parse(folder).root) return undefined;
  const { user, assertBoundary } = reserved();
  if (user.some(path => isWindowsPathAtOrUnder(path, folder))) return undefined;
  // The PATH spelling too: whoever writes beside a link chooses what it names.
  for (const path of new Set([folder, winPath.dirname(found)])) assertBoundary(path);
  return image;
}

function qualify(command: string, holderRoots: readonly string[], saved: readonly string[]): ContainedPathRuntime | undefined {
  // Ave's own PATH: a package can set the one its process receives.
  const found = findHostProgram(command, process.env, "win32");
  const image = found === null ? undefined : admitProgram(command, found, () => reservedFolders(holderRoots, saved));
  if (image === undefined) return undefined;
  const configs = [".npmrc", "etc\\npmrc"].map(name => winPath.join(winPath.dirname(image), name));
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

export interface ShellPathRuntimes {
  /** The programs PATH finds, whether or not their folder may be opened, and the person's read rule that keeps one closed. */
  readonly installed: readonly { readonly name: string; readonly image: string; readonly closedBy?: string }[];
  /** `matched` holds the files that the person's read patterns name in the folder. */
  readonly folders: readonly { readonly folder: string; readonly denyRead: readonly string[]; readonly matched?: MxcMatchedFolder }[];
}

const SHELL_RUNTIMES = ["node", "bun", "python"];

/** Settings files of the three and their package managers that can hold a sign-in. */
const RUNTIME_SETTINGS = [
  ".npmrc", "etc\\npmrc", "node_modules\\npm\\npmrc", "node_modules\\npm\\.npmrc", "bunfig.toml", ".bunfig.toml",
  "pip.ini", "pip.conf", ".pypirc", ".condarc", "condarc", "Lib\\distutils\\distutils.cfg",
  "Lib\\site-packages\\setuptools\\_distutils\\distutils.cfg",
];

/** The folder on a fixed drive that a PATH entry names. */
function pathFolder(entry: string): string | undefined {
  const folder = /^\s*"?([a-z]:[\\/][^"]*)/iu.exec(entry)?.[1];
  return folder !== undefined && onFixedDrive(folder) ? folder : undefined;
}

/** The first real image on PATH. An app execution alias is no install. A folder or a program that leads to a network share is
 * not asked: an offline share would hold up the app. */
function findInstalled(command: string): string | undefined {
  for (const entry of (process.env.PATH ?? "").split(";")) {
    const folder = pathFolder(entry);
    if (folder === undefined) continue;
    try {
      if (admitLocalRoute(folder).physical === undefined) continue;
      for (const extension of ["com", "exe"]) admitLocalRoute(winPath.join(folder, `${command}.${extension}`));
    } catch {
      continue;
    }
    const found = findHostProgram(command, { PATH: entry }, "win32");
    if (found !== null && findWindowsImage(found) === found) return found;
  }
  return undefined;
}

type InstalledRuntimes = readonly { readonly name: string; readonly image: string }[];
let keptSearch: { readonly path: string; readonly installed: InstalledRuntimes; readonly state: string } | undefined;

/**
 * Which objects the folders on PATH and the found programs are, and when each last changed: a program put into an earlier
 * folder changes that folder. One batch. Undefined when one of them cannot tell, such as a folder of a file system without
 * change times.
 */
function searchState(installed: InstalledRuntimes, mode?: "fresh"): string | undefined {
  const folders = [...new Set((process.env.PATH ?? "").split(";").flatMap(entry => pathFolder(entry) ?? []))];
  const images = installed.map(({ image }) => image);
  const entries = admitWindowsLookupPaths([...folders, ...images], "mxc-launch", mode);
  const rows: unknown[] = [];
  for (const path of [...folders, ...images]) {
    const entry = entries.get(path);
    if (entry === undefined) return undefined;
    if (entry.kind !== "missing" && (entry.changeTime === null || entry.changeTime === "0")) return undefined;
    rows.push([path, entry.target, entry.kind, entry.identity, entry.kind === "missing" ? entry.anchor : entry.changeTime]);
  }
  return JSON.stringify(rows);
}

/** The installed programs. The search is kept until PATH, one of its folders or a found program changes. */
function installedRuntimes(): InstalledRuntimes {
  const path = process.env.PATH ?? "";
  if (keptSearch !== undefined && keptSearch.path === path && keptSearch.state === searchState(keptSearch.installed)) return keptSearch.installed;
  keptSearch = undefined;
  const search = (): InstalledRuntimes => withSharedLookups(() => SHELL_RUNTIMES.flatMap(name => {
    const image = findInstalled(name);
    return image === undefined ? [] : [{ name, image }];
  }));
  const installed = search();
  const state = searchState(installed, "fresh");
  // Kept only when a second search, after the state was read, finds the same.
  if (state !== undefined && isDeepStrictEqual(search(), installed)) keptSearch = { path, installed, state };
  return installed;
}

/** Bun's own folder, or the one a package manager keeps a Bun release in. */
function isBunFolder(folder: string): boolean {
  const { BUN_INSTALL } = process.env;
  return /\\(?:\.bun\\bin|apps\\bun\\[^\\]+|bun-windows-[^\\]+|node_modules\\bun\\bin)$/iu.test(folder)
    || (BUN_INSTALL !== undefined && BUN_INSTALL !== "" && winPath.join(BUN_INSTALL, "bin").toLowerCase() === folder.toLowerCase());
}

/** Whether the folder is the program's own install, and not one that holds a copy, a shim or a virtual environment of it. */
function isInstallFolder(name: string, folder: string): boolean {
  const holds = (child: string): boolean => {
    const path = winPath.join(folder, child);
    return admitWindowsLookupPaths([path], "mxc-launch").get(path)?.kind === "dir";
  };
  // A Conda base install holds every environment made from it, each with settings files of its own.
  if (holds("conda-meta")) return false;
  return name === "bun" ? isBunFolder(folder) : holds(name === "node" ? "node_modules\\npm" : "Lib");
}

/** A read rule of the person's that keeps the whole folder closed. */
class ClosedByReadRule extends Error {
  constructor(readonly rule: string) {
    super(`the read rule ${rule} reaches it`);
  }
}

function shellRuntimeFolder(name: string, found: string, reserved: () => ReservedFolders): ShellPathRuntimes["folders"][number] | undefined {
  const image = admitProgram(name, found, reserved);
  if (image === undefined) return undefined;
  const folder = winPath.dirname(image);
  if (!isInstallFolder(name, folder)) return undefined;
  const userDenies = userReadDeniesInside(folder);
  if ("closedBy" in userDenies) throw new ClosedByReadRule(userDenies.closedBy);
  const settings = RUNTIME_SETTINGS.map(file => winPath.join(folder, file));
  const observed = admitWindowsLookupPaths([...settings, ...userDenies.literals.map(({ path }) => path)], "mxc-launch");
  // The container cannot start with a read deny on an absent path, or on one spelled through a link.
  const deniable = (path: string): boolean => {
    const entry = observed.get(path);
    return entry !== undefined && entry.kind !== "missing" && entry.target.toLowerCase() === winPath.normalize(path).toLowerCase();
  };
  const unheld = userDenies.literals.find(({ path }) => !deniable(path));
  if (unheld !== undefined) throw new ClosedByReadRule(unheld.rule);
  const denyRead = settings.filter(path => observed.get(path)?.kind !== "missing");
  if (!denyRead.every(deniable)) throw new Error("a settings file in it cannot be denied");
  if (userDenies.patterns.length === 0) return { folder, denyRead };
  const matched = matchReadPatterns(folder, userDenies.patterns);
  if ("closedBy" in matched) throw new ClosedByReadRule(matched.closedBy);
  return { folder, denyRead, matched };
}

/**
 * The installed Node, Bun and Python of an isolated shell and which of their folders it may read. A folder that cannot be
 * checked stays closed, and the shell starts as it does without it.
 * @param roots where the shell works or may write
 */
export async function resolveShellPathRuntimes(roots: readonly string[]): Promise<ShellPathRuntimes> {
  if (process.platform !== "win32") return { installed: [], folders: [] };
  let installed: ShellPathRuntimes["installed"] = [];
  const closed = (subject: string, error: unknown): void => { log.debug("%s stays closed to the isolated shell: %s", subject, errorMessage(error)); };
  try {
    installed = withWindowsRuntimePathFacts(installedRuntimes);
    if (installed.length === 0) return { installed, folders: [] };
    const saved = await savedWriteFolders();
    const local = process.env.LOCALAPPDATA ?? winPath.join(homedir(), "AppData\\Local");
    const staging = [winPath.join(homedir(), "Downloads"), winPath.join(local, "Temp")];
    return withWindowsRuntimePathFacts(() => withLocalityDecision(() => {
      const reserved = reservedFolders([...roots, ...staging], saved, true);
      const folders: ShellPathRuntimes["folders"][number][] = [];
      return { folders, installed: installed.map(({ name, image }) => {
        let closedBy = userReadDenyOver(image);
        try {
          const opened = shellRuntimeFolder(name, image, () => reserved);
          if (opened !== undefined) folders.push(opened);
        } catch (error) {
          closed(name, error);
          if (error instanceof ClosedByReadRule) closedBy ??= error.rule;
        }
        return { name, image, ...(closedBy === undefined ? {} : { closedBy }) };
      }) };
    }));
  } catch (error) {
    closed("The installed runtimes", error);
    return { installed, folders: [] };
  }
}

/** Programs that come with a runtime, by the file that shows they did. */
const RUNTIME_COMPANIONS: Readonly<Record<string, { readonly runtime: string; readonly file: string }>> = {
  npm: { runtime: "node", file: "npm.cmd" }, npx: { runtime: "node", file: "npx.cmd" }, bunx: { runtime: "bun", file: "bunx.exe" },
};

/** The note for a failed PowerShell command that named an installed runtime the isolated shell could not start. Without it
 * the shell's "not recognized" reads as a missing program, and the model sets out to install it. */
export function installedRuntimeNotStartedNote(output: string, exitCode: number | null | undefined, installed: ShellPathRuntimes["installed"]): string | undefined {
  if (exitCode === 0 || exitCode === null || exitCode === undefined || installed.length === 0) return undefined;
  // PowerShell wraps its report at the console width, in separate CLIXML records when its error stream is redirected.
  const report = output.replace(/(?:_x000D__x000A_<\/S><S S="Error">|\r?\n) */gu, "").replaceAll("&amp;", "&");
  const targets = [...report.matchAll(/ObjectNotFound: \(([^()]+):String\) \[\], CommandNotFoundException/gu)].map(match => match[1] ?? "");
  if (report.includes("ApplicationFailedException")) targets.push(...[...report.matchAll(/'([\w.]+\.(?:exe|cmd))'/giu)].map(match => match[1] ?? ""));
  for (const target of targets) {
    const program = winPath.basename(target).toLowerCase().replace(/\.(?:exe|cmd)$/u, "");
    const companion = Object.hasOwn(RUNTIME_COMPANIONS, program) ? RUNTIME_COMPANIONS[program] : undefined;
    const runtime = installed.find(({ name }) => name === (companion?.runtime ?? program));
    if (runtime === undefined) continue;
    const { image, closedBy } = runtime;
    const file = companion === undefined ? image : winPath.join(winPath.dirname(image), companion.file);
    if (companion !== undefined && !existsSync(file)) continue;
    // The report shortens a long path, so a spelled path is looked for in the whole of it.
    if (/[\\/]/u.test(target) && !report.toLowerCase().includes(file.toLowerCase())) continue;
    return closedBy === undefined ? t("sandboxPolicy.installedRuntimeNotStarted", { program })
      : t("sandboxPolicy.installedRuntimeClosedByRule", { program, rule: closedBy });
  }
  return undefined;
}
