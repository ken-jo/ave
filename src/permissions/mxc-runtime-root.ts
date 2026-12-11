import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync, closeSync, constants as fsConstants, fstatSync, futimesSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync,
  rmdirSync, unlinkSync, writeFileSync, type BigIntStats, type Stats,
} from "node:fs";
import { constants as osConstants, homedir, userInfo } from "node:os";
import { posix as posixPath, win32 as winPath } from "node:path";
import { isPackagedElectronProcess } from "../boot/dev-flags.js";
import { createLogger } from "../lib/logger.js";
import { renameDirectorySyncOnce } from "../lib/transient-fs-lock-retry.js";
import { parseProcStat } from "../lib/proc-stat.js";
import { aveHome } from "../shared/ave-home.js";
import { AVE_HOME_ISOLATION_GUARD_ACTIVE } from "../shared/ave-home-test-guard.js";
import type { WindowsDaclFacts } from "../shared/windows-path-facts.js";
import { MxcProcessContractError } from "./mxc-extension-errors.js";
import { assertMxcHolderStaging } from "./mxc-filesystem-ownership.js";
import {
  isLegacyPrivateRoot, isWindowsDrivePath, needsHomesReinherit, WINDOWS_RUNTIME_HOST, windowsLocalAppData, windowsRuntimeRootFailure, windowsRuntimeRootMoved, type MxcWindowsRuntimeHost,
} from "./mxc-runtime-root-windows.js";

const log = createLogger("mxc-runtime-root");

/** No owned, private, non-link runtime root outside the Ave home could be established. The start is refused: nothing a
 * container needs is ever placed under the Ave home instead. */
export class MxcRuntimeRootError extends Error {
  readonly code: string = "mxc-runtime-root-unavailable";
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MxcRuntimeRootError";
  }
}

/** The cache directory's filesystem cannot hold the lock a runtime root needs. A restart does not change that. */
export class MxcRuntimeRootUnsupportedFilesystemError extends MxcRuntimeRootError {
  override readonly code = "mxc-runtime-root-unsupported-filesystem";
  constructor(message = "The cache directory's filesystem does not support file locks, so no container runtime root can be held there", options?: ErrorOptions) {
    super(message, options);
    this.name = "MxcRuntimeRootUnsupportedFilesystemError";
  }
}

/** What the selector reads from the host. Production uses `currentMxcRuntimeHost()`; a test replaces single fields. */
export interface MxcRuntimeHost {
  readonly platform: NodeJS.Platform;
  /** The account's cache directory: `~/Library/Caches` on macOS, `$XDG_CACHE_HOME` or `~/.cache` on Linux, the local
   * application data directory on Windows. */
  readonly cacheHome: string;
  readonly uid: number | undefined;
  readonly pid: number;
  readonly aveHome: string;
  /** Whether a process with this pid exists, whoever owns it. */
  processExists(pid: number): boolean;
  /** A value that differs between two processes that had the same pid, or null when it cannot be read. */
  processStart(pid: number): string | null;
  /** How Windows creates and proves the root. Absent on the other platforms. */
  readonly windows?: MxcWindowsRuntimeHost | undefined;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the pid exists and belongs to another account.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function linuxProcessStart(pid: number): string | null {
  try {
    const startTicks = parseProcStat(pid, readFileSync(`/proc/${pid}/stat`, "utf8")).starttime;
    // Ticks count from boot, so the boot is part of the identity.
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return boot.length === 0 ? null : `${boot}:${startTicks}`;
  } catch {
    return null;
  }
}

function darwinProcessStart(pid: number): string | null {
  try {
    // A fixed zone and locale, so the same process reads the same across a clock-zone change.
    const out = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { LC_ALL: "C", TZ: "UTC" }, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length === 0 ? null : out;
  } catch {
    return null;
  }
}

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

/** Under the test runner the root lives in the run's own directory, never in the account's cache. */
function currentCacheHome(): string {
  const platform = process.platform;
  if (AVE_HOME_ISOLATION_GUARD_ACTIVE && !isPackagedElectronProcess()) {
    const flavor = platform === "win32" ? winPath : posixPath;
    const base = process.env.AVE_TEST_SANDBOX_BASE;
    // Test setup uses the host's path spelling, while callers can simulate another platform.
    if (!base || !(posixPath.isAbsolute(base) || winPath.isAbsolute(base))) {
      refuse("Container runtime tests require an absolute AVE_TEST_SANDBOX_BASE");
    }
    return flavor.join(base, "mxc-cache");
  }
  if (platform === "win32") return windowsLocalAppData(process.env, homedir());
  return mxcCacheHome(platform, process.env, homedir());
}

export function currentMxcRuntimeHost(): MxcRuntimeHost {
  const platform = process.platform;
  return {
    platform,
    cacheHome: currentCacheHome(),
    uid: typeof process.getuid === "function" ? process.getuid() : undefined,
    pid: process.pid,
    aveHome: aveHome(),
    processExists,
    processStart: platform === "linux" ? linuxProcessStart : platform === "darwin" ? darwinProcessStart : () => null,
    windows: platform === "win32" ? WINDOWS_RUNTIME_HOST : undefined,
  };
}

/** The refusal of a directory that is not the one start-up established: kept as it is by every caller that words a refusal. */
const REPLACED = "Container runtime root is no longer the directory established when the sandbox started";

function refuse(message: string, cause?: unknown): never {
  throw new MxcRuntimeRootError(message, cause === undefined ? undefined : { cause });
}

function posixUid(host: Pick<MxcRuntimeHost, "platform" | "uid">): number {
  if (host.platform !== "darwin" && host.platform !== "linux") {
    refuse(`Container runtime root has no placement on ${host.platform}`);
  }
  if (host.uid === undefined) refuse("Container runtime root needs the account's user id");
  return host.uid;
}

const privateTo = (entry: Stats, uid: number): boolean =>
  !entry.isSymbolicLink() && entry.isDirectory() && entry.uid === uid && (entry.mode & 0o077) === 0;

/** Inspect the entry itself, creating a private directory if the name is free. */
function inspectOrCreatePrivateDirectory(path: string, what: string): Stats {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") refuse(`${what} could not be created`, error);
  }
  try {
    return lstatSync(path);
  } catch (error) {
    return refuse(`${what} could not be inspected`, error);
  }
}

/** Require a real directory of this account closed to every other account. */
function ensurePrivateDirectory(path: string, uid: number, what: string): string {
  assertPrivateDirectory(inspectOrCreatePrivateDirectory(path, what), uid, what);
  return path;
}

function assertPrivateDirectory(entry: Stats, uid: number, what: string): void {
  if (!privateTo(entry, uid)) refuse(`${what} is a link, not a directory, not this account's, or open to other accounts`);
}

const atOrUnder = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);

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

function assertIsolatedMacCache(cacheHome: string, platform: NodeJS.Platform): void {
  if (platform !== "darwin" || !(AVE_HOME_ISOLATION_GUARD_ACTIVE || process.env.AVE_HOME_ISOLATION_GUARD_ACTIVE === "1") || isPackagedElectronProcess()) return;
  const accountCache = mxcCacheHome("darwin", {}, userInfo().homedir);
  const spellings = (path: string): string[] => {
    const named = posixPath.resolve(path).toLowerCase();
    try {
      return [named, canonicalWhereItExists(path).toLowerCase()];
    } catch {
      // Keep the spelling for malformed paths. Root establishment rejects them separately.
      return [named];
    }
  };
  const protectedPaths = spellings(accountCache);
  if (spellings(cacheHome).some((path) => protectedPaths.some((parent) => atOrUnder(path, parent)))) {
    refuse("Container runtime tests cannot use the real account cache; use an isolated test home or sandbox base");
  }
}

const rootUnder = (cacheHome: string, flavor: typeof posixPath = posixPath): string => flavor.join(cacheHome, AVE_APP_ID, "mxc-runtime");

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

/** The container backend's own state: the runtime root, whose staging and run directories are host-created per holder.
 * As spelled; write admission resolves it strictly. */
export function mxcConfinementStatePaths(): string[] {
  return [rootUnder(currentCacheHome(), process.platform === "win32" ? winPath : posixPath)];
}

/** The runtime root's planned path, with the cache directory resolved. The app's directory and the root's own name
 * are never resolved: a link at either is refused when the root is established, not followed. */
function plannedRuntimeRoot(host: MxcRuntimeHost): string {
  posixUid(host);
  if (!posixPath.isAbsolute(host.cacheHome)) refuse("The account's cache directory is not an absolute path");
  assertIsolatedMacCache(host.cacheHome, host.platform);
  try {
    return rootUnder(canonicalWhereItExists(host.cacheHome));
  } catch (error) {
    return refuse("The account's cache directory could not be resolved", error);
  }
}

function assertOutsideAveHome(root: string, host: MxcRuntimeHost): void {
  const home = posixPath.resolve(host.aveHome);
  let canonicalHome: string;
  try {
    // Resolved as far as it exists: a home that is not there yet is still compared through its real ancestors.
    canonicalHome = canonicalWhereItExists(home);
  } catch (error) {
    refuse("The Ave home could not be resolved", error);
  }
  // macOS volumes fold case by default; folding refuses more, never less.
  const fold = (path: string): string => host.platform === "darwin" ? path.toLowerCase() : path;
  if ([home, canonicalHome].map(fold).some((path) => atOrUnder(fold(root), path) || atOrUnder(path, fold(root)))) {
    refuse("Container runtime root overlaps the Ave home");
  }
}

/** Every directory from the cache directory up to the filesystem root must be root's or this account's, and writable
 * by no one else unless it is sticky: otherwise another account could replace a directory on the way to the root. */
function assertAncestorsHeld(cacheHome: string, uid: number): void {
  for (let current = cacheHome; ; current = posixPath.dirname(current)) {
    let entry: Stats;
    try {
      entry = lstatSync(current);
    } catch (error) {
      refuse("A directory above the container runtime root could not be inspected", error);
    }
    if (!entry.isDirectory() || (entry.uid !== 0 && entry.uid !== uid) || ((entry.mode & 0o022) !== 0 && (entry.mode & 0o1000) === 0)) {
      refuse(`A directory above the container runtime root is not held by this account or the system: ${current}`);
    }
    if (posixPath.dirname(current) === current) return;
  }
}

/** The deepest directory of `path` that exists. */
function nearestExisting(path: string): string {
  for (let current = path; ; current = posixPath.dirname(current)) {
    if (lstatSync(current, { throwIfNoEntry: false }) !== undefined || posixPath.dirname(current) === current) return current;
  }
}

/** `mark` is a file this process created inside the root when it established it. A filesystem may hand a new
 * directory the inode of one just removed, so device and inode alone do not tell a replaced root from the original;
 * a replacement does not contain the file. */
interface EstablishedRoot { readonly root: string; readonly dev: number | bigint; readonly ino: number | bigint; readonly mark: string }

/** The marks this process created. It removes them when it exits; a crash leaves an empty file. */
const ownMarks = new Set<string>();

function removeOwnMarksAtExit(): void {
  for (const path of ownMarks) {
    try { unlinkSync(path); } catch { /* already gone with its root */ }
  }
}

/**
 * Create this process's mark in the root, exclusively (a link at the name is refused, never followed). Every running
 * instance of this account shares the root and keeps its own mark, and no instance removes another's: a pid names a
 * process only inside one pid namespace, and a file's age against start-up depends on a clock a container may not
 * share, so neither proves that a mark's process is gone, and a mark removed in error refuses a running instance's
 * container starts.
 */
function markEstablished(root: string, host: MxcRuntimeHost, flavor: typeof posixPath = posixPath): string {
  const mark = `.established-${host.pid}-${randomBytes(16).toString("hex")}`;
  const path = flavor.join(root, mark);
  try {
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    return refuse("Container runtime root could not be marked as established", error);
  }
  if (ownMarks.size === 0) process.once("exit", removeOwnMarksAtExit);
  ownMarks.add(path);
  return mark;
}

function holdsMark(known: EstablishedRoot, uid: number): boolean {
  const entry = lstatSync(posixPath.join(known.root, known.mark), { throwIfNoEntry: false });
  return entry?.isFile() === true && entry.uid === uid && entry.nlink === 1;
}

/** One entry per cache directory this process tried to establish a root under: the root, or null when it failed. */
const established = new Map<string, EstablishedRoot | null>();
/** Why start-up could not establish the root, per cache directory. */
const establishFailures = new Map<string, string>();
/** Cache directories whose filesystem start-up found unable to hold a runtime root's lock. */
const unsupportedFilesystems = new Set<string>();

/** This process's own runtime root on macOS, by cache directory: its id and the lock it holds for its life. */
const ownInstances = new Map<string, { readonly id: string; fd: number }>();
const INSTANCE_ID = /^[0-9a-f]{8}$/u;
const LOCK_SUFFIX = ".lock";
/** Eight hex digits keep socket paths below the root short; a name already taken is skipped, never shared. */
const INSTANCE_ATTEMPTS = 8;
/** `O_EXLOCK` from macOS `<sys/fcntl.h>`: `open` takes an exclusive `flock` in the same call. Node does not export it.
 * The kernel releases the lock when the process exits, however it exits, so a lock that can be taken proves its owner
 * gone. The file exists before the lock is taken, so a creator re-checks that the name is still the file it locked. */
const O_EXLOCK = 0x20;
const LOCK_FLAGS = fsConstants.O_RDWR | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK | O_EXLOCK;

/**
 * Take the lock at `path` without waiting: its descriptor, or undefined while another process holds it. A link, or
 * anything but this account's plain file with one name, is refused.
 */
function tryLock(path: string, uid: number, create: boolean): number | undefined {
  let fd: number;
  try {
    fd = openSync(path, LOCK_FLAGS | (create ? fsConstants.O_CREAT | fsConstants.O_EXCL : 0), 0o600);
  } catch (error) {
    const { code, errno } = error as NodeJS.ErrnoException;
    if (code === "EAGAIN") return undefined;
    // No `flock` on this filesystem: no root can be held here, now or after a restart. Node names errno 102
    // (`EOPNOTSUPP`) on macOS only "Unknown system error -102", so the number is compared too.
    if (code === "ENOTSUP" || code === "EOPNOTSUPP" || errno === -osConstants.errno.EOPNOTSUPP) throw new MxcRuntimeRootUnsupportedFilesystemError(undefined, { cause: error });
    throw error;
  }
  const entry = fstatSync(fd);
  // Removed between the open and its lock (another start-up's sweep took it first): there is nothing at the name to hold.
  if (entry.nlink === 0) {
    closeSync(fd);
    return undefined;
  }
  if (!entry.isFile() || entry.uid !== uid || entry.nlink !== 1) {
    closeSync(fd);
    throw new Error("the lock is not this account's plain file");
  }
  return fd;
}

/**
 * On macOS the runtime root is per process: `<cache home>/<app id>/mxc-runtime/<id>`, beside `<id>.lock`, which this
 * process creates exclusively with an exclusive lock and holds for its life. The shared parent keeps every check the
 * single root had and is what the read floor denies. A second instance therefore never shares or re-creates another's
 * root, and the start-up sweep removes only roots whose lock it can take. Re-establishing (`ownId`) creates this
 * process's own root again at the same path and never adopts a directory that is there.
 */
function createRuntimeRoot(host: MxcRuntimeHost, ownId?: string): EstablishedRoot {
  const parent = createRuntimeRootParent(host);
  if (host.platform !== "darwin") return markedRoot(parent, host);
  const uid = posixUid(host);
  if (ownId === undefined) sweepStaleInstanceRoots(parent, uid);
  for (let attempt = 0; attempt < INSTANCE_ATTEMPTS; attempt += 1) {
    const id = ownId ?? randomBytes(4).toString("hex");
    const lock = posixPath.join(parent, `${id}${LOCK_SUFFIX}`);
    const held = ownInstances.get(host.cacheHome);
    if (ownId === undefined || !holdsLockAt(held, lock)) {
      let fd: number | undefined;
      try {
        fd = tryLock(lock, uid, true);
      } catch (error) {
        if (error instanceof MxcRuntimeRootUnsupportedFilesystemError) throw error;
        // A name that is already there is another process's lock.
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          if (ownId !== undefined) refuse(REPLACED);
          continue;
        }
        return refuse("Container runtime root could not be locked as this process's", error);
      }
      // Another start-up's sweep locked the new file first (EAGAIN), or locked it, found no root and removed it before
      // this open's lock was taken: the lock held is then on a file no longer at the name. Neither is this process's.
      if (fd !== undefined && !holdsLockAt({ fd }, lock)) {
        closeSync(fd);
        fd = undefined;
      }
      if (fd === undefined) {
        if (ownId !== undefined) refuse(REPLACED);
        continue;
      }
      if (held !== undefined) {
        try { closeSync(held.fd); } catch { /* the lock on the removed file goes with it */ }
      }
      ownInstances.set(host.cacheHome, { id, fd });
    }
    const root = posixPath.join(parent, id);
    try {
      mkdirSync(root, { mode: 0o700 });
    } catch (error) {
      // A directory that is already there is another's, however private it is: never this process's. At start-up
      // the name is given up (its new lock removed while still held) and another is tried; re-establishing refuses.
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        if (ownId !== undefined) refuse(REPLACED);
        releaseOwnLock(host.cacheHome, lock);
        continue;
      }
      return refuse("Container runtime root could not be created", error);
    }
    let entry: Stats;
    try {
      entry = lstatSync(root);
    } catch (error) {
      return refuse("Container runtime root could not be inspected", error);
    }
    assertPrivateDirectory(entry, uid, "Container runtime root");
    return markedRoot(root, host);
  }
  return refuse("Container runtime root could not be given a free name");
}

/** Remove this process's lock file under `lock` while still holding it, then release it. */
function releaseOwnLock(cacheHome: string, lock: string): void {
  const own = ownInstances.get(cacheHome);
  ownInstances.delete(cacheHome);
  if (own === undefined) return;
  try {
    if (holdsLockAt(own, lock)) unlinkSync(lock);
  } finally {
    closeSync(own.fd);
  }
}

/** Whether `lock` is still the file this process holds locked. */
function holdsLockAt(held: { fd: number } | undefined, lock: string): boolean {
  if (held === undefined) return false;
  try {
    const open = fstatSync(held.fd);
    const named = lstatSync(lock, { throwIfNoEntry: false });
    return named?.isFile() === true && named.dev === open.dev && named.ino === open.ino;
  } catch {
    return false;
  }
}

function markedRoot(root: string, host: MxcRuntimeHost): EstablishedRoot {
  const mark = markEstablished(root, host);
  try {
    const identity = lstatSync(root);
    return { root, dev: identity.dev, ino: identity.ino, mark };
  } catch (error) {
    return refuse("Container runtime root could not be inspected", error);
  }
}

/**
 * The macOS start-up sweep of other processes' roots. A root is removed only while this process holds the lock beside
 * it, which only a process that has exited releases, and only while it holds no shell staging: a background shell's
 * marker there is recovery evidence (`sweepMxcBackgroundShells`), removed by that recovery. A root with no lock, a lock
 * another process holds, or recovery evidence is kept, and nothing else under the parent is touched. Failure only warns.
 */
function sweepStaleInstanceRoots(parent: string, uid: number): void {
  for (const id of instanceIds(parent)) {
    const root = posixPath.join(parent, id);
    const lock = `${root}${LOCK_SUFFIX}`;
    let fd: number | undefined;
    try {
      fd = tryLock(lock, uid, false);
      if (fd === undefined) continue;
      const entry = lstatSync(root, { throwIfNoEntry: false });
      if (entry !== undefined) {
        if (!entry.isDirectory() || entry.uid !== uid) throw new Error("the locked name is not this account's directory");
        if (readdirSync(root).some((name) => SHELL_STAGING_NAME.test(name))) continue;
        removeTreeWithoutFollowingLinks(root, entry.dev);
      }
      // Last, while still held: a process that takes the name later finds neither.
      unlinkSync(lock);
    } catch (error) {
      log.warn(`stale container runtime root not removed: ${(error as Error).message}`);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

const SHELL_STAGING_NAME = /^shell-[a-zA-Z0-9]{6}$/u;

/** The instance ids under `parent` that have a lock beside them. */
function instanceIds(parent: string): string[] {
  try {
    return readdirSync(parent).filter((name) => name.endsWith(LOCK_SUFFIX))
      .map((name) => name.slice(0, -LOCK_SUFFIX.length)).filter((id) => INSTANCE_ID.test(id));
  } catch (error) {
    log.warn(`stale container runtime roots not listed: ${(error as Error).message}`);
    return [];
  }
}

/**
 * macOS: where background shell staging of exited processes may still be, for its recovery to read: the roots
 * start-up kept because they hold such staging (their lock is free), and the shared parent, where versions before
 * per-process roots kept it. Empty elsewhere: Linux shares one root.
 */
export function mxcRetainedRuntimeRoots(host: MxcRuntimeHost = currentMxcRuntimeHost()): string[] {
  if (host.platform !== "darwin") return [];
  const uid = posixUid(host);
  const own = requireMxcContainerStartRoot(host);
  const parent = posixPath.dirname(own);
  const kept = instanceIds(parent).map((id) => posixPath.join(parent, id)).filter((root) => {
    if (root === own || lstatSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) return false;
    let fd: number | undefined;
    try {
      fd = tryLock(`${root}${LOCK_SUFFIX}`, uid, false);
      return fd !== undefined;
    } catch {
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  });
  return [...kept, parent];
}

/**
 * What no sandboxed process may be granted, start in or read: every process's runtime root. On macOS that is the
 * shared parent of the per-process roots, so another instance's root is kept out as this process's own is; on Linux
 * and Windows it is the one root.
 */
export function mxcRuntimeRootsArea(root: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" ? posixPath.dirname(root) : root;
}

/** The single root on Linux, the shared parent of the per-process roots on macOS: every check the root ever had. */
function createRuntimeRootParent(host: MxcRuntimeHost): string {
  const uid = posixUid(host);
  const planned = plannedRuntimeRoot(host);
  // Before anything is created.
  assertOutsideAveHome(planned, host);
  // The directories that already exist above the root, before any is created beneath them: a refused one is left as it was.
  assertAncestorsHeld(nearestExisting(posixPath.dirname(posixPath.dirname(planned))), uid);
  let cacheHome: string;
  try {
    mkdirSync(host.cacheHome, { recursive: true, mode: 0o700 });
    cacheHome = realpathSync.native(host.cacheHome);
  } catch (error) {
    return refuse("The account's cache directory could not be created or resolved", error);
  }
  assertAncestorsHeld(cacheHome, uid);
  const appDirectory = posixPath.join(cacheHome, AVE_APP_ID);
  let entry: Stats;
  try {
    try {
      mkdirSync(appDirectory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    entry = lstatSync(appDirectory);
  } catch (error) {
    return refuse("The app's cache directory could not be created", error);
  }
  if (entry.isSymbolicLink() || !entry.isDirectory() || entry.uid !== uid || (entry.mode & 0o022) !== 0) {
    refuse("The app's cache directory is a link, not a directory, not this account's, or writable by other accounts");
  }
  const root = ensurePrivateDirectory(posixPath.join(appDirectory, "mxc-runtime"), uid, "Container runtime root");
  // The cache directory was created or replaced between planning and creation: the checked placement is not this one.
  if (root !== planned) refuse("The account's cache directory changed while the container runtime root was established");
  return root;
}

const windowsAtOrUnder = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent.endsWith("\\") ? parent : `${parent}\\`);

function windowsRuntimeHost(host: MxcRuntimeHost): MxcWindowsRuntimeHost {
  if (host.platform !== "win32") refuse(`Container runtime root has no Windows placement on ${host.platform}`);
  if (host.windows === undefined) refuse("Container runtime root needs the Windows directory helpers");
  return host.windows;
}

/** The Windows root's planned path, with the local application data directory resolved. A share, a device path or a
 * mapped drive (which resolves to its share) is refused before anything is created. */
function plannedWindowsRuntimeRoot(host: MxcRuntimeHost): string {
  if (!isWindowsDrivePath(host.cacheHome)) refuse("The account's local application data directory is not a local drive path");
  let cacheHome: string;
  try {
    cacheHome = canonicalWhereItExists(host.cacheHome, winPath);
  } catch (error) {
    return refuse("The account's local application data directory could not be resolved", error);
  }
  if (!isWindowsDrivePath(cacheHome)) refuse("The account's local application data directory resolves to a share or a device");
  return rootUnder(cacheHome, winPath);
}

function assertOutsideWindowsAveHome(root: string, host: MxcRuntimeHost): void {
  const home = winPath.resolve(host.aveHome);
  let canonicalHome: string;
  try {
    canonicalHome = canonicalWhereItExists(home, winPath);
  } catch (error) {
    refuse("The Ave home could not be resolved", error);
  }
  // Windows paths fold case.
  const folded = root.toLowerCase();
  if ([home, canonicalHome].map((path) => path.toLowerCase()).some((path) => windowsAtOrUnder(folded, path) || windowsAtOrUnder(path, folded))) {
    refuse("Container runtime root overlaps the Ave home");
  }
}

/** Create `path` if it is absent, then require a real directory: a link or junction at the name is refused, not followed. */
function ensureWindowsDirectory(path: string, what: string): string {
  try {
    mkdirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") refuse(`${what} could not be created`, error);
  }
  let entry: Stats;
  try {
    entry = lstatSync(path);
  } catch (error) {
    return refuse(`${what} could not be inspected`, error);
  }
  if (entry.isSymbolicLink() || !entry.isDirectory()) refuse(`${what} is a link or not a directory`);
  return path;
}

/** The existing `homes` child's facts, or undefined when it is absent or not a plain directory (its own proof refuses that). */
function existingHomesFacts(windows: MxcWindowsRuntimeHost, root: string): WindowsDaclFacts | undefined {
  const homes = winPath.join(root, "homes");
  const entry = lstatSync(homes, { throwIfNoEntry: false });
  return entry?.isDirectory() === true && !entry.isSymbolicLink() ? windows.readFacts(homes) : undefined;
}
function createWindowsRuntimeRoot(host: MxcRuntimeHost): EstablishedRoot {
  const windows = windowsRuntimeHost(host);
  const planned = plannedWindowsRuntimeRoot(host);
  // Before anything is created.
  assertOutsideWindowsAveHome(planned, host);
  let cacheHome: string;
  try {
    mkdirSync(host.cacheHome, { recursive: true });
    cacheHome = realpathSync.native(host.cacheHome);
  } catch (error) {
    return refuse("The account's local application data directory could not be created or resolved", error);
  }
  // The app's directory inherits its access: only the root is private, and the root is what is proved.
  const root = winPath.join(ensureWindowsDirectory(winPath.join(cacheHome, AVE_APP_ID), "The app's local data directory"), "mxc-runtime");
  if (root !== planned) refuse("The account's local application data directory changed while the container runtime root was established");
  const existing = lstatSync(root, { throwIfNoEntry: false });
  if (existing === undefined) {
    try {
      // The private descriptor is part of the creation, so the root is never open to the accounts its parent admits.
      windows.createPrivateDirectory(root);
    } catch (error) {
      return refuse("Container runtime root could not be created", error);
    }
  } else if (existing.isSymbolicLink() || !existing.isDirectory()) {
    refuse("Container runtime root is a link or not a directory");
  }
  // A root that was already there is proved as it is: it is never given a new descriptor, replaced or bypassed.
  let failure: string | undefined;
  try {
    let facts = windows.readFacts(root);
    // The single exception to "never a new descriptor": the exact older user-only shape gains SYSTEM, then is proved again.
    if (existing !== undefined && (isLegacyPrivateRoot(facts) || needsHomesReinherit(facts, existingHomesFacts(windows, root)))) {
      windows.upgradeLegacyPrivateDirectory(root);
      facts = windows.readFacts(root);
    }
    failure = windowsRuntimeRootFailure(facts, root);
  } catch (error) {
    return refuse("Container runtime root could not be inspected", error);
  }
  if (failure !== undefined) refuse(`Container runtime root ${root} cannot be used: ${failure}`);
  const mark = markEstablished(root, host, winPath);
  try {
    // The 64-bit file id carries the record's sequence number, so a directory created in a removed one's place differs.
    const identity = lstatSync(root, { bigint: true });
    return { root, dev: identity.dev, ino: identity.ino, mark };
  } catch (error) {
    return refuse("Container runtime root could not be inspected", error);
  }
}

/** Refuse a root whose path no longer leads to it through real directories alone. */
function assertWindowsRuntimeRootUnmoved(root: string): void {
  const moved = windowsRuntimeRootMoved(root);
  if (moved !== undefined) refuse(`Container runtime root is no longer reached as it was when the sandbox started: ${moved}`);
}

/** The Windows root that start-up established, still the same directory at the same real path. The descriptor proved
 * then is not read again: only this account or an administrator can rewrite it. */
function requireWindowsRuntimeRoot(host: MxcRuntimeHost): string {
  windowsRuntimeHost(host);
  const known = established.get(host.cacheHome);
  if (known === undefined || known === null) {
    const reason = establishFailures.get(host.cacheHome);
    refuse(`Container runtime root was not established when the sandbox started${reason === undefined ? "" : `: ${reason}`}`);
  }
  let same: boolean;
  try {
    const entry = lstatSync(known.root, { bigint: true });
    const mark = lstatSync(winPath.join(known.root, known.mark), { bigint: true, throwIfNoEntry: false });
    same = !entry.isSymbolicLink() && entry.isDirectory() && entry.dev === known.dev && entry.ino === known.ino
      && mark?.isFile() === true && mark.nlink === 1n;
  } catch (error) {
    return refuse("Container runtime root is no longer there", error);
  }
  if (!same) refuse("Container runtime root is no longer the directory established when the sandbox started");
  assertWindowsRuntimeRootUnmoved(known.root);
  assertOutsideWindowsAveHome(known.root, host);
  return known.root;
}

/**
 * Establish the one directory everything a container needs lives under. On Linux: `<cache home>/<app id>/
 * mxc-runtime`; on macOS this process's own `<cache home>/<app id>/mxc-runtime/<id>` below that shared parent
 * (`createRuntimeRoot`). Each is mode 0700, owned by this account, never a link or below one in the app's own directory, below only
 * directories held by this account or the system, and neither inside nor above the Ave home. The Ave home is a denied
 * directory, and the macOS sandbox lets a deny override every allow, so a grant nested inside it cannot work there.
 * The root itself is host-only: a container is granted its own run directory beneath it and nothing above that.
 *
 * Sandbox start-up calls this once, before the first wrap, and the outcome is kept for the life of the process. A
 * sandboxed process started while the root was absent may carry no deny for it (Linux omits a read deny for a path
 * that does not exist), so a root that was not established then is never created later: a second call returns the
 * established root or refuses again. A failure throws `MxcRuntimeRootError`, before anything is created when the
 * placement itself is refused; no caller may place staging elsewhere instead.
 *
 * On Windows it is `<local application data>\<app id>\mxc-runtime`: a real directory on an NTFS volume of this
 * machine, reached through no link or junction, created with a protected access control list that names this account
 * alone, and neither inside nor above the Ave home. It is host-only there too.
 */
export function establishMxcRuntimeRoot(host: MxcRuntimeHost = currentMxcRuntimeHost()): string {
  if (established.has(host.cacheHome)) return requireMxcRuntimeRoot(host);
  established.set(host.cacheHome, null);
  establishFailures.delete(host.cacheHome);
  unsupportedFilesystems.delete(host.cacheHome);
  let root: EstablishedRoot;
  try {
    root = host.platform === "win32" ? createWindowsRuntimeRoot(host) : createRuntimeRoot(host);
  } catch (error) {
    if (error instanceof MxcRuntimeRootError) establishFailures.set(host.cacheHome, error.message);
    if (error instanceof MxcRuntimeRootUnsupportedFilesystemError) unsupportedFilesystems.add(host.cacheHome);
    throw error;
  }
  established.set(host.cacheHome, root);
  return root.root;
}

/** A test stands in for a new process: it forgets what start-up recorded for one cache directory. */
export function _forgetMxcRuntimeRootForTest(cacheHome: string): void {
  established.delete(cacheHome);
  establishFailures.delete(cacheHome);
  unsupportedFilesystems.delete(cacheHome);
  const own = ownInstances.get(cacheHome);
  if (own !== undefined) closeSync(own.fd);
  ownInstances.delete(cacheHome);
  homesParents.clear();
}

/**
 * On macOS, a root start-up established that is now absent is established again, with the whole start-up proof
 * (ancestors held, private directory, outside the Ave home, a fresh mark). The root lives in the account's cache
 * directory, which cache cleaners and people empty while Ave runs; without this one removal refused every container
 * start until Ave restarted. Only an absent root is re-established: a root that is there but is not the one
 * established (another directory, or this process's mark gone) still refuses. Linux keeps refusing an absent root:
 * its placeholder journal and holder markers live in the root and are reconciled only at start-up.
 */
function reestablishAbsentMacRuntimeRoot(host: MxcRuntimeHost, absent: unknown): EstablishedRoot {
  if (host.platform !== "darwin" || (absent as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
    return refuse("Container runtime root is no longer there", absent);
  }
  let root: EstablishedRoot;
  try {
    // This process's own path again, never a new name: what was granted and denied by path stays the same.
    const ownId = ownInstances.get(host.cacheHome)?.id;
    if (ownId === undefined) refuse("Container runtime root was not established when the sandbox started");
    root = createRuntimeRoot(host, ownId);
  } catch (error) {
    if (error instanceof MxcRuntimeRootUnsupportedFilesystemError || (error instanceof MxcRuntimeRootError && error.message === REPLACED)) throw error;
    return refuse("Container runtime root is no longer there and could not be created again", error);
  }
  established.set(host.cacheHome, root);
  log.warn("container runtime root was removed while Ave ran; established it again");
  return root;
}

/**
 * The runtime root a run may be created under: the one sandbox start-up established, still the same directory. A root
 * that was not established at start-up, was replaced since, or is no longer this account's private directory refuses
 * the run. A removed one refuses too, except on macOS, where it is established again (`reestablishAbsentMacRuntimeRoot`).
 */
export function requireMxcRuntimeRoot(host: MxcRuntimeHost = currentMxcRuntimeHost()): string {
  if (host.platform === "win32") return requireWindowsRuntimeRoot(host);
  const uid = posixUid(host);
  let known = established.get(host.cacheHome);
  if (unsupportedFilesystems.has(host.cacheHome)) throw new MxcRuntimeRootUnsupportedFilesystemError();
  if (known === undefined || known === null) refuse("Container runtime root was not established when the sandbox started");
  let entry: Stats;
  try {
    entry = lstatSync(known.root);
  } catch (error) {
    known = reestablishAbsentMacRuntimeRoot(host, error);
    try {
      entry = lstatSync(known.root);
    } catch (again) {
      return refuse("Container runtime root could not be inspected", again);
    }
  }
  let marked: boolean;
  try {
    marked = holdsMark(known, uid);
  } catch (error) {
    return refuse("Container runtime root could not be inspected", error);
  }
  if (!privateTo(entry, uid) || entry.dev !== known.dev || entry.ino !== known.ino || !marked) {
    refuse("Container runtime root is no longer the directory established when the sandbox started");
  }
  assertOutsideAveHome(known.root, host);
  return known.root;
}

const STAGING_PARENT_NAME = "staging";
const STAGING_PARENT_LABEL = "Container staging parent";

/** The staging path for diagnostics that must not allocate directories. On macOS, where each process has its own
 * root, it is the shared parent: every process's staging lies under it. */
export function mxcStagingParentPath(): string {
  if (process.platform === "darwin") return mxcRuntimeRootFloorPath();
  const flavor = process.platform === "win32" ? winPath : posixPath;
  return flavor.join(mxcRuntimeRootFloorPath(), STAGING_PARENT_NAME);
}

/** An existing POSIX staging parent must be private. Launch creates an absent parent. */
export function assertMxcPosixStagingParentReady(runtimeRoot: string, host: MxcRuntimeHost = currentMxcRuntimeHost()): void {
  const uid = posixUid(host);
  const path = posixPath.join(runtimeRoot, STAGING_PARENT_NAME);
  let entry: Stats | undefined;
  try {
    entry = lstatSync(path, { throwIfNoEntry: false });
  } catch (error) {
    refuse(`${STAGING_PARENT_LABEL} could not be inspected`, error);
  }
  if (entry !== undefined) assertPrivateDirectory(entry, uid, STAGING_PARENT_LABEL);
}

/**
 * Where holder staging directories are created, per platform. This is the only place that decides it.
 *
 * Every platform: `<runtime root>/staging`, outside the Ave home, under the root that start-up established. On
 * Windows it inherits the root's access, a link or junction at the name is refused, and every call reads the root's
 * path again, before and after staging is created: a caller creates a holder tree right after a call. Nothing falls
 * back into the Ave home.
 */
export function mxcStagingParent(platform: NodeJS.Platform = process.platform, host?: MxcRuntimeHost): string {
  const current = host ?? currentMxcRuntimeHost();
  if (current.platform !== platform) refuse("Container staging is resolved on the platform it runs on");
  if (platform === "win32") {
    const root = requireMxcRuntimeRoot(current);
    const staging = ensureWindowsDirectory(winPath.join(root, STAGING_PARENT_NAME), STAGING_PARENT_LABEL);
    // Again once staging exists: a path swapped while it was created is refused before anything is placed in it.
    assertWindowsRuntimeRootUnmoved(root);
    return staging;
  }
  return ensurePrivateDirectory(posixPath.join(requireMxcRuntimeRoot(current), STAGING_PARENT_NAME), posixUid(current), STAGING_PARENT_LABEL);
}

/** Under the test runner only: the root the run's set-up proved and published by identity
 * (`config/vitest.globalSetup.ts`), taken by a test file that has not established one itself. Each file loads this
 * module anew, and the proof starts PowerShell. A root the set-up refused is published by nobody: a file establishes its own or is refused. */
function rootOfThisTestRun(host: MxcRuntimeHost): string | undefined {
  if (!AVE_HOME_ISOLATION_GUARD_ACTIVE || established.has(host.cacheHome)) return undefined;
  const planned = plannedWindowsRuntimeRoot(host);
  let published: unknown;
  try {
    published = JSON.parse(process.env.AVE_TEST_MXC_RUNTIME_ROOT ?? "null");
  } catch {
    return undefined;
  }
  if (!Array.isArray(published) || published[0] !== planned) return undefined;
  const entry = lstatSync(planned, { bigint: true, throwIfNoEntry: false });
  return entry?.isDirectory() === true && !entry.isSymbolicLink()
    && String(entry.dev) === published[1] && String(entry.ino) === published[2] ? planned : undefined;
}

/**
 * The private runtime root established at sandbox start-up, still the same directory (`requireMxcRuntimeRoot`). Windows
 * tests may use the root proved by the test runner. A root that was refused, never established or replaced refuses
 * the start; a removed one refuses too, except on macOS, where this process's own root is established again.
 */
export function requireMxcContainerStartRoot(host: MxcRuntimeHost = currentMxcRuntimeHost()): string {
  if (host.platform === "win32") return rootOfThisTestRun(host) ?? requireMxcRuntimeRoot(host);
  return requireMxcRuntimeRoot(host);
}

/**
 * Sandbox start-up only: establish the runtime root by its proof and create `<runtime root>\homes`, beside `staging`,
 * where Windows sandbox HOMEs and their owner markers go. It inherits the root's access, so only this account reaches
 * it; a confined process is granted its own HOME inside it and nothing else, and the markers sit where no confined
 * process is granted. POSIX container HOMEs live inside the individual run's staging directory.
 */
export function establishMxcSandboxHomesParent(host: MxcRuntimeHost = currentMxcRuntimeHost()): string {
  if (host.platform !== "win32") refuse("Sandbox HOMEs live under the container runtime root on Windows only");
  const root = rootOfThisTestRun(host) ?? establishMxcRuntimeRoot(host);
  ensureWindowsDirectory(winPath.join(root, "homes"), "Sandbox HOME parent");
  // Again once it exists: a path swapped while it was created is refused before a HOME is placed in it.
  assertWindowsRuntimeRootUnmoved(root);
  return verifiedHomesParent(root);
}

/**
 * The sandbox HOME parent start-up established (under the test runner, the one the run's set-up created), still the
 * same directory. It creates and proves nothing: without a root and HOME parent from start-up every HOME is refused,
 * and nothing falls back to the host temp directory. POSIX container HOMEs live inside the run's staging directory.
 */
export function mxcSandboxHomesParent(host: MxcRuntimeHost = currentMxcRuntimeHost()): string {
  if (host.platform !== "win32") refuse("Sandbox HOMEs live under the container runtime root on Windows only");
  const root = requireMxcContainerStartRoot(host);
  if (!homesParents.has(root) && rootOfThisTestRun(host) !== root) refuse("Sandbox HOME parent was not established when the sandbox started");
  return verifiedHomesParent(root);
}

function verifiedHomesParent(root: string): string {
  const homes = winPath.join(root, "homes");
  let entry: BigIntStats;
  let real: string;
  try {
    entry = lstatSync(homes, { bigint: true });
    real = realpathSync.native(homes);
  } catch (error) {
    return refuse("Sandbox HOME parent could not be inspected", error);
  }
  // The directory this process first saw there, for as long as it runs: a caller asks again after it creates a HOME
  // and before the sweep removes one, and a replaced parent is refused.
  const known = homesParents.get(root) ?? { dev: entry.dev, ino: entry.ino };
  if (entry.isSymbolicLink() || !entry.isDirectory() || entry.dev !== known.dev || entry.ino !== known.ino
    || real.toLowerCase() !== homes.toLowerCase()) {
    refuse("Sandbox HOME parent is no longer the directory first used under the container runtime root");
  }
  homesParents.set(root, known);
  return homes;
}

const homesParents = new Map<string, { dev: bigint; ino: bigint }>();

/** One run's directories on macOS and Linux. `root` is the run's only write grant; `home` and `temp` lie inside it. */
export interface MxcRunStaging {
  readonly root: string;
  readonly home: string;
  readonly temp: string;
  /** A directory for the run's unix sockets, created on first use. It sits outside `root` on a short path, because a
   * socket address holds about a hundred bytes. Granting it is the caller's decision. */
  socketDirectory(): string;
}

/** `instance` tells two copies of this module in one process apart: each copy knows only its own live runs. */
interface RunOwner { readonly pid: number; readonly start: string; readonly instance: string }

const INSTANCE = randomBytes(8).toString("hex");

const OWNER_SUFFIX = ".owner";
const RETIRED_SUFFIX = ".retired";
const OWNER_MAX_BYTES = 256;
const RUN_ID = /^[0-9a-f]{32}$/u;
/** `sun_path` holds 104 bytes on macOS and 108 on Linux, including the terminator. */
const SOCKET_PATH_MAX_BYTES: Partial<Record<NodeJS.Platform, number>> = { darwin: 103, linux: 107 };

export class LinuxPrivateSocketError extends Error {}

const socketNamespaceName = (uid: number): string => `ave-holder-sockets-${uid}`;

/**
 * The account's socket namespace as the Linux read floor names it: one fixed directory name under the system temporary
 * directory, a function of that directory and the effective user alone. It holds no process state, so every Ave process
 * of the account names the same path at any time, whether or not the directory exists. Never throws.
 */
export function linuxPrivateSocketRoots(): string[] {
  const uid = process.geteuid?.();
  if (uid === undefined) return [];
  let base = "/tmp";
  try { base = realpathSync.native(base); } catch { /* As spelled: a deny on a path nothing can be created under costs nothing. */ }
  return [posixPath.join(base, socketNamespaceName(uid))];
}

/** The namespace this process established first, held open: an open directory's inode is never handed to another
 * entry, so the device and inode tell a replaced directory from the original for as long as this process runs. */
let socketNamespace: { readonly path: string; readonly fd: number } | undefined;

const SOCKET_NAMESPACE_CLAIM_ATTEMPTS = 3;

/** Create the directory, or inspect the entry holding its name. An entry that disappears between the two is claimed again. */
function claimSocketNamespace(path: string): Stats {
  for (let attempt = 0; attempt < SOCKET_NAMESPACE_CLAIM_ATTEMPTS; attempt += 1) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new Error("The account's socket directory could not be created", { cause: error });
    }
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry !== undefined) return entry;
  }
  throw new Error("The account's socket directory name kept disappearing while it was claimed");
}

const sameDirectory = (fd: number, path: string): boolean => {
  const held = fstatSync(fd, { bigint: true });
  const named = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return named?.isDirectory() === true && named.dev === held.dev && named.ino === held.ino;
};

function linuxSocketNamespaceLocation(): LinuxSocketNamespaceLocation {
  const uid = posixUid({ platform: process.platform, uid: process.geteuid?.() });
  try {
    const base = realpathSync.native("/tmp");
    assertAncestorsHeld(base, 0);
    return { path: posixPath.join(base, socketNamespaceName(uid)), uid };
  } catch (cause) {
    throw new LinuxPrivateSocketError("The system temporary directory could not be verified", { cause });
  }
}

function assertPrivateSocketNamespace(entry: Stats, uid: number): void {
  if (!privateTo(entry, uid)) {
    throw new LinuxPrivateSocketError("The account's socket directory name is held by an entry that is not this account's private directory");
  }
}

function holdsSocketNamespace(path: string): boolean {
  return socketNamespace?.path === path && sameDirectory(socketNamespace.fd, path);
}

function assertSocketNamespaceHeld(held: boolean): void {
  if (!held) {
    throw new LinuxPrivateSocketError("The account's socket directory was replaced after this process first used it");
  }
}

interface LinuxSocketNamespaceLocation {
  readonly path: string;
  readonly uid: number;
}

/** Inspect the namespace without claiming it, holding a descriptor, or refreshing timestamps. */
export function checkLinuxSocketNamespace(use: "mask" | "allocate"): LinuxSocketNamespaceLocation {
  try {
    const location = linuxSocketNamespaceLocation();
    const { path, uid } = location;
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry !== undefined) assertPrivateSocketNamespace(entry, uid);
    if (use === "allocate" && socketNamespace !== undefined) assertSocketNamespaceHeld(holdsSocketNamespace(path));
    return location;
  } catch (cause) {
    if (cause instanceof LinuxPrivateSocketError) throw cause;
    throw new LinuxPrivateSocketError("The account's socket directory could not be inspected", { cause });
  }
}

/** Masking accepts a private replacement without inheriting the original directory's socket allocations. */
export function checkLinuxSocketNamespaceForMask(): LinuxSocketNamespaceLocation {
  return checkLinuxSocketNamespace("mask");
}

/**
 * The account's socket namespace as it stands now. `held` is false once the name no longer holds the directory this
 * process established first: containers it started earlier mask that one, not its replacement.
 */
function establishLinuxSocketNamespace({ path, uid }: LinuxSocketNamespaceLocation): { readonly path: string; readonly held: boolean } {
  try {
    assertPrivateSocketNamespace(claimSocketNamespace(path), uid);
    if (socketNamespace === undefined) {
      const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
      try {
        if (!privateTo(fstatSync(fd), uid) || !sameDirectory(fd, path)) {
          throw new LinuxPrivateSocketError("The account's socket directory changed while it was claimed");
        }
      } catch (error) {
        closeSync(fd);
        throw error;
      }
      socketNamespace = { path, fd };
    }
    const held = holdsSocketNamespace(path);
    if (held) {
      // An age-based temp cleaner reads these times: a directory in use is not an idle one. Best effort: the directory
      // is established either way.
      const now = new Date();
      try { futimesSync(socketNamespace.fd, now, now); } catch (error) {
        log.warn("The account's socket directory times could not be refreshed: %s", String(error));
      }
    }
    return { path, held };
  } catch (cause) {
    if (cause instanceof LinuxPrivateSocketError) throw cause;
    throw new LinuxPrivateSocketError("The account's socket directory could not be established", { cause });
  }
}

/**
 * Establish the account's socket namespace and return its path: the one directory every Unix socket of this account
 * lives under, and the one every Linux container and sandbox-runtime wrap masks. Every container start comes here
 * before its rows are ranked, and every sandbox-runtime launch before it is wrapped, so neither starts while the name
 * is absent or held by another entry. There is no second name: an entry of
 * another account, a file or a link there refuses by name. The directory is never removed.
 */
export function requireLinuxSocketNamespace(): string {
  return establishLinuxSocketNamespace(checkLinuxSocketNamespaceForMask()).path;
}

function removeSocketDirectory(path: string): void {
  try { rmdirSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function makePrivateSocketDirectory(prefix: string, uid: number): string {
  const path = mkdtempSync(prefix);
  try {
    const entry = lstatSync(path);
    if (!privateTo(entry, uid) || (entry.mode & 0o777) !== 0o700) {
      throw new Error("A new socket directory is not a private 0700 directory of this account");
    }
    return path;
  } catch (error) {
    removeSocketDirectory(path);
    throw error;
  }
}

/** One launch's socket allocation: its two socket paths in a per-run directory of the account's socket namespace. */
export interface LinuxPrivateSockets {
  readonly proxyPath: string;
  readonly probePath: string;
  remove(): void;
}

/** The allocations this process made and has not removed. Membership is by object, so a path spelled like an endpoint,
 * another holder's endpoint included, is not one. */
const liveSocketAllocations = new WeakSet<LinuxPrivateSockets>();

/**
 * The one path a container request may open inside the account's socket namespace: an endpoint of the allocation the
 * launch itself holds. The caller proves ownership by presenting the allocation, not a path; an object this process
 * did not allocate, or one already removed, refuses.
 */
export function ownLinuxSocketEndpoint(sockets: LinuxPrivateSockets, endpoint: "proxy" | "probe"): string {
  if (!liveSocketAllocations.has(sockets)) {
    throw new LinuxPrivateSocketError("A container request names a socket endpoint its launch does not hold");
  }
  return endpoint === "proxy" ? sockets.proxyPath : sockets.probePath;
}

/** A private per-run directory for pathname sockets inside the account's socket namespace. The fixed system temp base
 * keeps addresses independent of cache paths and TMPDIR. Requests and other staged files belong in the container
 * runtime root. `remove` takes the per-run directory alone: the namespace stays for the containers that mask it. */
export function createLinuxPrivateSockets(): LinuxPrivateSockets {
  try {
    const location = checkLinuxSocketNamespaceForMask();
    // A replaced namespace takes no socket from this process again: containers it started earlier mask the original.
    const { path, held } = establishLinuxSocketNamespace(location);
    assertSocketNamespaceHeld(held);
    const directory = makePrivateSocketDirectory(posixPath.join(path, "h-"), location.uid);
    try {
      // The per-run directory was made by name: the name must still be the directory this process holds.
      checkLinuxSocketNamespace("allocate");
      const proxyPath = posixPath.join(directory, "proxy.sock");
      const probePath = posixPath.join(directory, "probe.sock");
      const limit = SOCKET_PATH_MAX_BYTES[process.platform];
      if (limit === undefined || Buffer.byteLength(proxyPath) > limit || Buffer.byteLength(probePath) > limit) {
        throw new Error(`Private socket paths exceed the ${limit}-byte address limit`);
      }
      const sockets: LinuxPrivateSockets = Object.freeze({
        proxyPath, probePath,
        remove: () => {
          liveSocketAllocations.delete(sockets);
          removeSocketDirectory(directory);
        },
      });
      liveSocketAllocations.add(sockets);
      return sockets;
    } catch (error) {
      try { removeSocketDirectory(directory); } catch { /* Under a replaced namespace the directory is no longer this process's to find. */ }
      throw error;
    }
  } catch (cause) {
    if (cause instanceof LinuxPrivateSocketError) throw cause;
    throw new LinuxPrivateSocketError("The private socket directory could not be established", { cause });
  }
}

/** Run roots this process created and has not yet been told to remove. A sweep never touches them. */
const liveRuns = new Set<string>();
const sweptParents = new Set<string>();

function selfOwner(host: MxcRuntimeHost): RunOwner {
  const start = host.processStart(host.pid);
  // Without it a crash would leave a tree no later run could prove abandoned.
  if (start === null) refuse("This process's start identity is unavailable, so its container directories could not be marked as owned");
  return { pid: host.pid, start, instance: INSTANCE };
}

export function assertMxcRunStagingOwnerAvailable(): void {
  selfOwner(currentMxcRuntimeHost());
}

const socketDirectoryOf = (runRoot: string): string =>
  posixPath.join(posixPath.dirname(posixPath.dirname(runRoot)), "s", posixPath.basename(runRoot).slice(0, 8));

/**
 * Create one run's staging: `<runtime root>/staging/<32 hex>/{home,temp}`, each 0700. A sibling `<id>.owner` records
 * this process (pid and start identity) before the directory exists, so a crash never leaves an unmarked tree. The
 * marker sits in the staging parent, which no container is granted, so a container cannot forge or remove it.
 */
export function createMxcRunStaging(host: MxcRuntimeHost = currentMxcRuntimeHost()): MxcRunStaging {
  const uid = posixUid(host);
  const parent = mxcStagingParent(host.platform, host);
  const owner = selfOwner(host);
  if (!sweptParents.has(parent)) {
    sweptParents.add(parent);
    sweepMxcRunStaging(host);
  }
  const root = posixPath.join(parent, randomBytes(16).toString("hex"));
  const home = posixPath.join(root, "home");
  const temp = posixPath.join(root, "temp");
  assertMxcHolderStaging({ stagingParent: parent, home, temp });
  writeFileSync(`${root}${OWNER_SUFFIX}`, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
  liveRuns.add(root);
  try {
    // Exclusive: an existing entry under a fresh random name is not this run's.
    for (const directory of [root, home, temp]) mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    liveRuns.delete(root);
    try { removeRunTree(root); } catch { /* the marked remainder is left for a sweep */ }
    return refuse("Container run staging could not be created", error);
  }
  let sockets: string | undefined;
  return Object.freeze({
    root, home, temp,
    socketDirectory: (): string => {
      if (sockets !== undefined) return sockets;
      if (!liveRuns.has(root)) throw new MxcProcessContractError("Container run staging was already removed");
      const directory = socketDirectoryOf(root);
      ensurePrivateDirectory(posixPath.dirname(directory), uid, "Container socket parent");
      try {
        // Exclusive: an existing entry is another run's with the same leading digits, and that run alone removes it.
        mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        return refuse("Container socket directory could not be created", error);
      }
      try {
        // The marker names the run the directory belongs to; only a directory so marked is ever removed with a run.
        writeFileSync(`${directory}${OWNER_SUFFIX}`, posixPath.basename(root), { flag: "wx", mode: 0o600 });
      } catch (error) {
        try { rmdirSync(directory); } catch { /* left unmarked, which nothing ever removes */ }
        return refuse("Container socket directory could not be marked as this run's", error);
      }
      sockets = directory;
      return directory;
    },
  });
}

/** A socket path inside the run's socket directory, refused when the platform could not bind it. On macOS the path
 * is `<home>/Library/Caches/<app id>/mxc-runtime/<8 hex>/s/<8 hex>/<name>` within 103 bytes: 71 of them are fixed, so
 * a name may be as long as 32 bytes less the home directory's length (22 for `/Users/you`, 9 for a 16-character
 * account name). A longer one is refused here, by name and byte count, before anything tries to bind it. */
export function mxcRunSocketPath(run: MxcRunStaging, name: string, platform: NodeJS.Platform = process.platform): string {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/u.test(name)) throw new MxcProcessContractError("Container socket name must be one plain file name");
  const path = posixPath.join(run.socketDirectory(), name);
  const limit = SOCKET_PATH_MAX_BYTES[platform];
  if (limit === undefined) refuse(`Container sockets have no placement on ${platform}`);
  if (Buffer.byteLength(path, "utf8") > limit) {
    refuse(`Container socket path is ${Buffer.byteLength(path, "utf8")} bytes, over the ${limit}-byte limit of a socket address`);
  }
  return path;
}

/**
 * Delete a tree without following links: a confined process may have planted one, and a recursive removal through it
 * would delete its target. A link is unlinked itself. A directory the process closed to its owner is reopened first.
 *
 * It never descends into another filesystem: a directory whose device differs from the run directory's is a mount
 * point, and the removal stops there and keeps the tree. Each directory is also checked to be the same one after it is
 * listed. A bind mount of the same filesystem has the same device and cannot be told apart this way; a backend that
 * binds host directories must do so inside the container's own mount namespace, where this process never sees them.
 * An entry another remover already took is skipped.
 */
function removeTreeWithoutFollowingLinks(path: string, device: number): void {
  const entry = lstatSync(path);
  if (!entry.isDirectory()) {
    unlinkSync(path);
    return;
  }
  if (entry.dev !== device) throw new Error(`another filesystem is mounted at ${path}`);
  if ((entry.mode & 0o700) !== 0o700) chmodSync(path, 0o700);
  const names = readdirSync(path);
  const listed = lstatSync(path);
  if (!listed.isDirectory() || listed.dev !== entry.dev || listed.ino !== entry.ino) throw new Error(`${path} was replaced while it was being removed`);
  for (const name of names) {
    try {
      removeTreeWithoutFollowingLinks(posixPath.join(path, name), device);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  rmdirSync(path);
}

function removeIfPresent(path: string): void {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) return;
  removeTreeWithoutFollowingLinks(path, entry.dev);
}

/** Remove the run's socket directory, only when its marker names this run: a directory with the same leading digits
 * that another run created is that run's. */
function removeRunSockets(root: string): void {
  const directory = socketDirectoryOf(root);
  const marker = `${directory}${OWNER_SUFFIX}`;
  const entry = lstatSync(marker, { throwIfNoEntry: false });
  if (entry === undefined || !entry.isFile() || entry.size > OWNER_MAX_BYTES) return;
  if (readFileSync(marker, "utf8") !== posixPath.basename(root)) return;
  removeIfPresent(directory);
  unlinkSync(marker);
}

/** Retire, then delete, one run's tree, its socket directory and, last, its owner marker. The rename comes first so
 * nothing reaches the tree by its granted name mid-removal. The marker goes last, and only once neither tree is left:
 * an interrupted removal, or one that raced another remover, stays provably this owner's for a later sweep. */
function removeRunTree(root: string): void {
  const retired = `${root}${RETIRED_SUFFIX}`;
  try {
    renameDirectorySyncOnce(root, retired);
  } catch (error) {
    // Already retired by an interrupted removal, or never created.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
    removeIfPresent(root);
  }
  removeIfPresent(retired);
  removeRunSockets(root);
  for (const tree of [root, retired]) {
    if (lstatSync(tree, { throwIfNoEntry: false }) !== undefined) throw new Error(`${tree} is still there`);
  }
  try {
    unlinkSync(`${root}${OWNER_SUFFIX}`);
  } catch (error) {
    // Already removed by another remover of the same tree.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Remove a run's directories. Call it only after the container's exit is confirmed, or for a start that never reached
 * creation. It accepts only a run this process created and has not removed; anything else is a contract violation.
 * A partial failure warns and leaves the marked remainder for a later sweep.
 */
export function removeMxcRunStaging(run: MxcRunStaging): void {
  if (!liveRuns.delete(run.root)) throw new MxcProcessContractError("Container run staging is not a live run of this process");
  try {
    removeRunTree(run.root);
  } catch (error) {
    log.warn(`container run staging removal incomplete: ${(error as Error).message}`);
  }
}

function readOwner(markerPath: string, uid: number): RunOwner | null {
  try {
    const entry = lstatSync(markerPath);
    if (!entry.isFile() || entry.uid !== uid || entry.nlink !== 1 || entry.size > OWNER_MAX_BYTES) return null;
    const parsed: unknown = JSON.parse(readFileSync(markerPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const { pid, start, instance } = parsed as Record<string, unknown>;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || typeof start !== "string" || start === ""
        || typeof instance !== "string" || instance === "") return null;
    return { pid, start, instance };
  } catch {
    return null;
  }
}

/** Whether the process that wrote a marker is provably gone. Anything undetermined counts as still running. */
function ownerIsGone(owner: RunOwner, host: MxcRuntimeHost): boolean {
  if (!host.processExists(owner.pid)) return true;
  const start = host.processStart(owner.pid);
  // A different start identity under the same pid is another process: the owner exited and its pid was reused.
  return start !== null && start !== owner.start;
}

/**
 * Remove what crashed or interrupted runs left under the staging parent. The runtime root is per account, so every Ave
 * home and every running instance of this account shares it; a tree is another instance's until its marker proves
 * otherwise. A tree is removed only when its sibling marker is a plain file of this account naming a process that is
 * provably gone, or naming this copy of this module in this process for a run it already released. Entries with no
 * marker, an unreadable marker, a live or undetermined owner (another copy of this module in this process included),
 * or another account's ownership are kept: nothing unproven to be abandoned is deleted. An owner that is gone does not
 * prove its container is; the removal's own guards (no link followed, no other filesystem entered) hold either way.
 * Failure only warns; a leftover never blocks a start.
 */
export function sweepMxcRunStaging(host: MxcRuntimeHost = currentMxcRuntimeHost()): void {
  const uid = posixUid(host);
  const parent = mxcStagingParent(host.platform, host);
  let self: RunOwner | null = null;
  try { self = selfOwner(host); } catch { /* without it, this process's own released runs are kept too */ }
  let names: string[];
  try {
    names = readdirSync(parent).filter((name) => name.endsWith(OWNER_SUFFIX) && RUN_ID.test(name.slice(0, -OWNER_SUFFIX.length)));
  } catch (error) {
    log.warn(`container run staging sweep skipped: ${(error as Error).message}`);
    return;
  }
  for (const name of names) {
    const root = posixPath.join(parent, name.slice(0, -OWNER_SUFFIX.length));
    if (liveRuns.has(root)) continue;
    const owner = readOwner(`${root}${OWNER_SUFFIX}`, uid);
    if (owner === null) continue;
    const own = self !== null && owner.pid === self.pid && owner.start === self.start && owner.instance === self.instance;
    if (!own && !ownerIsGone(owner, host)) continue;
    try {
      for (const tree of [root, `${root}${RETIRED_SUFFIX}`]) {
        const entry = lstatSync(tree, { throwIfNoEntry: false });
        if (entry !== undefined && !(entry.isDirectory() && entry.uid === uid)) throw new Error("the marked entry is not this account's directory");
      }
      removeRunTree(root);
    } catch (error) {
      log.warn(`abandoned container run staging not removed: ${(error as Error).message}`);
    }
  }
}
