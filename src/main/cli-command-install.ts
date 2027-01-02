// Install and remove the `ave` command from Settings. Windows: a marked batch shim in %LOCALAPPDATA%\Ave\bin plus Ave's own user
// PATH entry. macOS: a marked shell shim in ~/.local/bin and a PATH line to copy; no admin rights and no shell profile edits.
// State is probed on every call. On Windows, Add records what it found so Remove gives back the PATH value it found.
// Uninstalling the app leaves both in place, so Settings says to remove first.
import { posix, win32 } from "node:path";
import { isOwnedCliShim, macCliShim, windowsCliShim } from "./cli-command-shim.js";
import type { CliCommandResult, CliCommandStatus } from "../shared/cli-command.js";
import {
  addAveToUserPath,
  planUserPathAdd,
  planUserPathRemove,
  recordedShimDirCreated,
  removeAveFromUserPath,
  type UserPathRecordFile,
  type UserPathStore,
} from "./user-path.js";

export interface CliCommandFs {
  /** The file's text, or null when it does not exist. */
  readText(path: string): string | null;
  /** Creates missing parent folders. */
  writeText(path: string, text: string, mode: number): void;
  remove(path: string): void;
  isDirectory(path: string): boolean;
  /** Removes the folder only when it is empty; never recursive. */
  removeEmptyDir(path: string): void;
}

export interface CliCommandDeps {
  readonly platform: NodeJS.Platform;
  readonly execPath: string;
  readonly cliEntryPath: string;
  readonly shimDir: string;
  readonly fs: CliCommandFs;
  readonly userPath?: UserPathStore;
  /** What the last PATH add found, so remove can give it back exactly. */
  readonly pathRecord?: UserPathRecordFile;
  readonly expand: (value: string) => string;
}

const MAC_PATH_LINE = 'export PATH="$HOME/.local/bin:$PATH"';

interface Target {
  readonly shimPath: string;
  readonly shim: string;
  readonly userPath: UserPathStore | null;
}

/** The app's own path holds a character the shim cannot quote (`"`, `%`, CR, LF); a user name may contain `%`. */
interface Unusable {
  readonly unusable: string;
  readonly userPath: UserPathStore | null;
}

function target(deps: CliCommandDeps): Target | Unusable | null {
  if (deps.shimDir === "") return null;
  const build = (shimPath: string, shim: () => string, userPath: UserPathStore | null): Target | Unusable => {
    try {
      return { shimPath, shim: shim(), userPath };
    } catch {
      return { unusable: shimPath, userPath };
    }
  };
  if (deps.platform === "win32") {
    if (!deps.userPath) return null;
    return build(win32.join(deps.shimDir, "ave.cmd"), () => windowsCliShim(deps.execPath, deps.cliEntryPath), deps.userPath);
  }
  if (deps.platform === "darwin") return build(posix.join(deps.shimDir, "ave"), () => macCliShim(deps.execPath, deps.cliEntryPath), null);
  return null;
}

// No shim can be written for this app, but Ave's own file and PATH entry can still be removed; anyone else's file stays occupied.
function unusableStatus(deps: CliCommandDeps, found: Unusable): CliCommandStatus {
  const text = deps.fs.readText(found.unusable);
  if (text !== null && !isOwnedCliShim(text)) return { state: "occupied", location: found.unusable };
  const leftover = text !== null || (found.userPath !== null && hasOwnPathEntry(deps, found.userPath));
  return { state: "unusable-path", location: found.unusable, leftover };
}

// An unreadable PATH still offers Remove, which then reports the read failure.
function hasOwnPathEntry(deps: CliCommandDeps, store: UserPathStore): boolean {
  try {
    return planUserPathRemove(store.read(), deps.expand).kind !== "unchanged";
  } catch {
    return true;
  }
}

// Windows only: the registry user PATH is what new terminals get. On macOS the app's own PATH is the login shell's at the
// start, or a fallback (program-search-path.ts), and says nothing certain about the next shell, so there is no probe; the line to copy is shown with every installed state.
function onUserPath(deps: CliCommandDeps, store: UserPathStore): boolean {
  try {
    return planUserPathAdd(store.read(), deps.expand).kind === "unchanged";
  } catch {
    return false;
  }
}

function statusOf(deps: CliCommandDeps, found: Target): CliCommandStatus {
  const location = found.shimPath;
  const text = deps.fs.readText(location);
  if (text === null) return { state: "not-installed", location };
  if (!isOwnedCliShim(text)) return { state: "occupied", location };
  if (text !== found.shim) return { state: "stale", location };
  if (!found.userPath) return { state: "installed", location, pathLine: MAC_PATH_LINE };
  return onUserPath(deps, found.userPath) ? { state: "installed", location } : { state: "not-on-path", location };
}

const UNSUPPORTED: CliCommandStatus = { state: "unsupported", location: "" };

export function cliCommandStatus(deps: CliCommandDeps): CliCommandStatus {
  const found = target(deps);
  if (!found) return UNSUPPORTED;
  return "unusable" in found ? unusableStatus(deps, found) : statusOf(deps, found);
}

export async function installCliCommand(deps: CliCommandDeps): Promise<CliCommandResult> {
  const found = target(deps);
  if (!found) return { ok: false, error: "cli-command-unsupported", status: UNSUPPORTED };
  if ("unusable" in found) return { ok: false, error: "unusable-path", status: unusableStatus(deps, found) };
  const text = deps.fs.readText(found.shimPath);
  if (text !== null && !isOwnedCliShim(text)) return { ok: false, error: "occupied", status: statusOf(deps, found) };
  // macOS: ~/.local/bin is shared with other tools, so only the Windows folder is Ave's to create and remove.
  const createdShimDir = found.userPath !== null && text === null && !deps.fs.isDirectory(deps.shimDir);
  if (text !== found.shim) {
    try {
      deps.fs.writeText(found.shimPath, found.shim, 0o755);
    } catch {
      return { ok: false, error: "shim-failed", status: statusOf(deps, found) };
    }
  }
  if (!found.userPath) return { ok: true, broadcast: false, status: statusOf(deps, found) };
  const change = await addAveToUserPath(found.userPath, deps.expand, deps.pathRecord, createdShimDir,
    () => deps.fs.readText(found.shimPath) === found.shim);
  if (!change.ok) return { ok: false, error: change.error, status: statusOf(deps, found) };
  return { ok: true, broadcast: change.broadcast, status: statusOf(deps, found) };
}

export function removeCliCommand(deps: CliCommandDeps): CliCommandResult {
  const found = target(deps);
  if (!found) return { ok: false, error: "cli-command-unsupported", status: UNSUPPORTED };
  const shimPath = "unusable" in found ? found.unusable : found.shimPath;
  const status = () => ("unusable" in found ? unusableStatus(deps, found) : statusOf(deps, found));
  let broadcast = false;
  const ownsShimDir = found.userPath !== null && recordedShimDirCreated(deps.pathRecord);
  if (found.userPath) {
    const change = removeAveFromUserPath(found.userPath, deps.expand, deps.pathRecord);
    if (!change.ok) return { ok: false, error: change.error, status: status() };
    broadcast = change.broadcast;
  }
  const text = deps.fs.readText(shimPath);
  if (text !== null && isOwnedCliShim(text)) {
    try {
      deps.fs.remove(shimPath);
    } catch {
      return { ok: false, error: "shim-failed", status: status() };
    }
  }
  if (ownsShimDir) {
    try {
      deps.fs.removeEmptyDir(deps.shimDir);
    } catch {
      // A folder that still holds anything, or is already gone, stays as it is.
    }
  }
  return { ok: true, broadcast, status: status() };
}
