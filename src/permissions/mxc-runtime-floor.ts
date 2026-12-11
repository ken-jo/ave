/**
 * Where the container runtime area is, with nothing else: the account's cache directory, the app's folder in it and the
 * runtime floor below that. A leaf module, so the path policy (`sensitive-paths.ts`) can name the floor without
 * importing the runtime root's establishment.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { posix as posixPath, win32 as winPath } from "node:path";
import { isPackagedElectronProcess } from "../boot/dev-flags.js";
import { AVE_HOME_ISOLATION_GUARD_ACTIVE } from "../shared/ave-home-test-guard.js";
import { MxcRuntimeRootError } from "./runtime-instance-root.js";

/** The electron-builder `appId` (package.json `build.appId`), which names the app's per-user directories. */
export const AVE_APP_ID = "ai.agent-connector.ave";

/**
 * The account's cache directory. It is per-user, so no other account can occupy a name in it; it is on disk, so a
 * HOME's worth of files fits; and nothing ages files out of it, as macOS does from the per-user temp directory after
 * days without a read. A `$XDG_CACHE_HOME` that is not absolute is ignored, as its specification says.
 */
export function mxcCacheHome(platform: NodeJS.Platform, env: Readonly<Record<string, string | undefined>>, home: string): string {
  if (platform === "darwin") return posixPath.join(home, "Library", "Caches");
  const xdg = env.XDG_CACHE_HOME;
  return xdg !== undefined && posixPath.isAbsolute(xdg) ? xdg : posixPath.join(home, ".cache");
}

/** A drive-letter path in normalized form: no share, device or extended prefix, no `.`/`..`, no forward slash. */
export function isWindowsDrivePath(path: string): boolean {
  return /^[A-Za-z]:\\/u.test(path) && !/[\0*?"<>|]/u.test(path) && winPath.normalize(path) === path;
}

/**
 * The account's local application data directory. It is per-user, it never roams to another machine or a share as the
 * roaming one does, and nothing ages files out of it as storage cleanup does from the temp directory. A `LOCALAPPDATA`
 * that is not a drive path is ignored. The value is only a starting point: the root under it is proved by what the OS
 * reports (`windowsRuntimeRootFailure`).
 */
export function windowsLocalAppData(env: Readonly<Record<string, string | undefined>>, home: string): string {
  const value = env.LOCALAPPDATA;
  return value !== undefined && isWindowsDrivePath(value) ? value.replace(/\\+$/u, "") : winPath.join(home, "AppData", "Local");
}

/** Under the test runner the root lives in the run's own directory, never in the account's cache. */
export function currentCacheHome(): string {
  const platform = process.platform;
  if (AVE_HOME_ISOLATION_GUARD_ACTIVE && !isPackagedElectronProcess()) {
    const flavor = platform === "win32" ? winPath : posixPath;
    const base = process.env.AVE_TEST_SANDBOX_BASE;
    // Test setup uses the host's path spelling, while callers can simulate another platform.
    if (!base || !(posixPath.isAbsolute(base) || winPath.isAbsolute(base))) {
      throw new MxcRuntimeRootError("Container runtime tests require an absolute AVE_TEST_SANDBOX_BASE");
    }
    return flavor.join(base, "mxc-cache");
  }
  if (platform === "win32") return windowsLocalAppData(process.env, homedir());
  return mxcCacheHome(platform, process.env, homedir());
}

/** `path` with its deepest existing ancestor resolved, so the result is canonical wherever it can be. Throws what the
 * filesystem raised for anything but an absent entry. */
export function canonicalWhereItExists(path: string, flavor: typeof posixPath = posixPath): string {
  const missing: string[] = [];
  for (let current = path; ; current = flavor.dirname(current)) {
    try {
      return flavor.join(realpathSync.native(current), ...missing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || flavor.dirname(current) === current) throw error;
      missing.unshift(flavor.basename(current));
    }
  }
}

export const rootUnder = (cacheHome: string, flavor: typeof posixPath = posixPath): string => flavor.join(cacheHome, AVE_APP_ID, "mxc-runtime");

/**
 * The path the sandbox read floor denies (`appOwnedSandboxPrivateRoots`): the runtime root, `<cache home>/<app id>/
 * mxc-runtime` (on Windows `<local application data>\<app id>\mxc-runtime`), whether or not it exists. The run directories are Ave-private data, as they were under the Ave home,
 * so every confined process that is not granted its own run directory is denied the whole root. A cache directory
 * that cannot be resolved refuses container starts only. With the cache directory resolved the path is canonical, as the macOS sandbox matches real
 * paths; otherwise it is the path as spelled, and a deny on a path nothing can be created under costs nothing.
 */
export function mxcRuntimeRootFloorPath(cacheHome: string = currentCacheHome(), platform: NodeJS.Platform = process.platform): string {
  const flavor = platform === "win32" ? winPath : posixPath;
  try {
    return rootUnder(canonicalWhereItExists(cacheHome, flavor), flavor);
  } catch {
    return rootUnder(cacheHome, flavor);
  }
}
