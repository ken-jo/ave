import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, open, opendir, readlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { withLocalityDecision } from "../../shared/local-path-io.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { verifiedFileIdentity } from "../../shared/verified-file-identity.js";
import { withWindowsPathInspection } from "../../shared/windows-boot-path-facts.js";
import { inspectLocalWindowsDrive } from "../../shared/windows-drive-locality.js";
import { WINDOWS_DRIVE_FIXED, windowsDriveType } from "../../shared/windows-drive-type.js";
import { createPermissionPathEvidence } from "../sensitive-paths.js";
import { captureShellWorkingDirectoryIdentity, type ShellWorkingDirectoryIdentity } from "../shell-working-directory-identity.js";
import { containsReadControlCharacter, type VerifiedReadTarget } from "./verified-local-read-argv.js";

const MAX_READ_ENTRIES = 4096;
const MAX_READ_DEPTH = 32;
const MAX_MOUNT_TABLE_BYTES = 1024 * 1024;
const LINUX_LOCAL_FILESYSTEMS = new Set(["ext2", "ext3", "ext4", "xfs", "btrfs", "f2fs", "zfs", "tmpfs"]);
const DARWIN_LOCAL_FILESYSTEMS = new Set(["apfs", "hfs", "msdos", "exfat", "ufs"]);
const IGNORE_FILES = new Set([".gitignore", ".ignore", ".rgignore"]);
const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:\\/u;

interface Mount { path: string; local: boolean }
interface ReadEntry { physical: string; stat?: BigIntStats }

export interface VerifiedReadInputs {
  readonly cwd: ShellWorkingDirectoryIdentity;
  readonly fingerprint: string;
  readonly admittedEntries?: ReadonlyMap<string, string>;
}

export interface VerifiedReadPath {
  readonly lexical: string;
  readonly physical: string;
}

export type VerifyReadPaths = (paths: readonly VerifiedReadPath[]) => boolean;

function decodeMountPath(path: string): string | undefined {
  if (/\\(?!040|011|012|134)/u.test(path)) return undefined;
  return path.replace(/\\(040|011|012|134)/gu, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8)));
}

async function mountTable(signal: AbortSignal | undefined): Promise<readonly Mount[]> {
  if (process.platform === "linux") {
    const fd = await open("/proc/self/mountinfo", "r");
    try {
      const buffer = Buffer.alloc(MAX_MOUNT_TABLE_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await fd.read(buffer, length, buffer.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length >= buffer.length) return [];
      const table = buffer.toString("utf8", 0, length);
      if (!table.endsWith("\n")) return [];
      const mounts = table.trimEnd().split("\n").map(line => {
        const fields = line.split(" ");
        const separator = fields.indexOf("-");
        const path = decodeMountPath(fields[4] ?? "");
        return path && isAbsolute(path) && separator >= 6 ? { path, local: LINUX_LOCAL_FILESYSTEMS.has(fields[separator + 1] ?? "") } : undefined;
      });
      return mounts.every(mount => mount !== undefined) ? mounts : [];
    } finally { await fd.close(); }
  }
  if (process.platform !== "darwin") return [];
  const output = await new Promise<string>((done, reject) => {
    execFile("/sbin/mount", [], { encoding: "utf8", env: { LANG: "C", LC_ALL: "C" },
      timeout: TOOL_TIMEOUT_POLICY.verifiedReadInspectionMs, maxBuffer: MAX_MOUNT_TABLE_BYTES, signal }, (error, stdout) => {
      if (error) reject(error);
      else done(stdout);
    });
  });
  const mounts = output.trimEnd().split("\n").map(line => {
    const match = /^[^\n]+? on (\/.*) \(([^()]*)\)$/u.exec(line);
    const [, path, details] = match ?? [];
    if (path === undefined || details === undefined || path.includes(" on ")) return undefined;
    const [format, ...flags] = details.split(", ");
    return { path, local: DARWIN_LOCAL_FILESYSTEMS.has(format ?? "") && flags.includes("local") };
  });
  return mounts.every(mount => mount !== undefined) ? mounts : [];
}

/**
 * Windows has no mount table to read. A drive qualifies only when its DOS mapping names a local volume (never a
 * redirector share or a substitute drive, whose backing path is not walked) and the OS reports a fixed disk, so
 * removable, optical and unknown drives do not. Any failure to ask is no proof.
 */
async function isLocalFixedWindowsDrive(drive: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const local = await inspectLocalWindowsDrive(drive, signal);
    signal?.throwIfAborted();
    return local && windowsDriveType(`${drive}\\`) === WINDOWS_DRIVE_FIXED;
  } catch {
    return false;
  }
}

/** Local-filesystem proof for one inspection; undefined when the platform has none. */
async function localFilesystem(signal: AbortSignal | undefined): Promise<{ local: (path: string) => boolean | Promise<boolean>; mountPoints: ReadonlySet<string> } | undefined> {
  if (process.platform === "win32") {
    const drives = new Map<string, boolean | Promise<boolean>>();
    return {
      local: (path) => {
        if (!WINDOWS_DRIVE_ROOT.test(path)) return false;
        const drive = path.slice(0, 2).toUpperCase();
        const known = drives.get(drive);
        if (known !== undefined) return known;
        const pending = isLocalFixedWindowsDrive(drive, signal).then(local => {
          drives.set(drive, local);
          return local;
        });
        drives.set(drive, pending);
        return pending;
      },
      mountPoints: new Set(),
    };
  }
  const mounts = await mountTable(signal);
  if (mounts.length === 0) return undefined;
  return { local: (path) => isLocal(path, mounts), mountPoints: new Set(mounts.map(mount => mount.path)) };
}

/** The root and components of an absolute path: `/` on POSIX, a drive root (`X:\`) on Windows. */
function pathComponents(path: string): { root: string; pieces: string[] } {
  if (process.platform !== "win32") return { root: "/", pieces: path.split("/").filter(Boolean) };
  if (!WINDOWS_DRIVE_ROOT.test(path)) throw new Error("Verified read requires a drive path");
  return { root: path.slice(0, 3), pieces: path.slice(3).split(/[\\/]/u).filter(Boolean) };
}

function normalizeDriveLetter(path: string): string {
  return path.replace(/^[a-z](?=:\\)/u, letter => letter.toUpperCase());
}

/** A link target as a path to resolve: Windows targets must name a drive path, never a share, volume or device. */
function linkDestination(link: string, parent: string): string {
  if (process.platform !== "win32") return isAbsolute(link) ? link : `${parent}/${link}`;
  const target = link.startsWith("\\\\?\\") ? link.slice(4) : link;
  if (WINDOWS_DRIVE_ROOT.test(target)) return target;
  if (isAbsolute(target) || /^[A-Za-z]:/u.test(target)) throw new Error("Verified read cannot follow this link");
  return `${parent}\\${target}`;
}

function isLocal(path: string, mounts: readonly Mount[]): boolean {
  let longest = -1;
  let local = false;
  for (const mount of mounts) {
    if (mount.path !== "/" && path !== mount.path && !path.startsWith(`${mount.path}/`)) continue;
    if (mount.path.length < longest) continue;
    local = mount.path.length > longest ? mount.local : local && mount.local;
    longest = mount.path.length;
  }
  return local;
}

/** Bound the known local read before opening directory entries or letting the native recipe reach them. */
export async function inspectVerifiedReadInputs(cwd: string, targets: readonly VerifiedReadTarget[], canRead?: VerifyReadPaths,
  callerSignal?: AbortSignal, skipRootGitMetadata = false, captureEntries = false): Promise<VerifiedReadInputs | undefined> {
  const budget = AbortSignal.timeout(TOOL_TIMEOUT_POLICY.verifiedReadInspectionMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, budget]) : budget;
  try {
    return await withWindowsPathInspection(inspect, { signal });
  } catch {
    return undefined;
  }

  async function inspect(): Promise<VerifiedReadInputs | undefined> {
    const filesystem = await localFilesystem(signal);
    if (filesystem === undefined) return undefined;
    const { mountPoints } = filesystem;
    let evidence = createPermissionPathEvidence(cwd, undefined, { inspectHostFiles: false, keyMaterialByName: true });
    const allowed = (paths: readonly VerifiedReadPath[]) => withLocalityDecision(() =>
      paths.every(({ lexical, physical }) => {
        const policy = evidence({ lexical, canonical: physical, effect: "read" });
        return !policy.admissionDenial && !policy.protectedControl && !policy.secret && !policy.projectEscape;
      }) && (canRead?.(paths) ?? true));

    const signatures = new Map<string, string>();
    const admittedEntries = captureEntries ? new Map<string, string>() : undefined;
    const statPath = async (path: string): Promise<BigIntStats | undefined> => {
      signal?.throwIfAborted();
      const local = filesystem.local(path);
      if (!(typeof local === "boolean" ? local : await local)) throw new Error("Verified read requires a local filesystem");
      signal.throwIfAborted();
      try {
        return await lstat(path, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return undefined;
      }
    };
    const resolveRead = async (path: string, followLeaf: boolean, hops = 0, projectMissing = false): Promise<ReadEntry> => {
      if (hops > MAX_READ_DEPTH) throw new Error("Verified read exceeded the link limit");
      const { root, pieces } = pathComponents(path);
      if (pieces.length > MAX_READ_DEPTH) throw new Error("Verified read exceeded the path limit");
      let physical = root;
      let stat = await statPath(physical);
      for (const [index, piece] of pieces.entries()) {
        if (!stat && projectMissing) return { physical: join(physical, ...pieces.slice(index)) };
        if (!stat?.isDirectory()) throw new Error("Verified read requires an existing parent");
        if (piece === ".") continue;
        const parent = physical;
        physical = join(physical, piece);
        stat = await statPath(physical);
        if (stat?.isSymbolicLink() && (followLeaf || index !== pieces.length - 1)) {
          const link = await readlink(physical);
          const separator = process.platform === "win32" ? "\\" : "/";
          const destination = [linkDestination(link, parent), ...pieces.slice(index + 1)].join(separator);
          return resolveRead(destination, followLeaf, hops + 1, projectMissing);
        }
      }
      return { physical, stat };
    };
    const remember = (lexical: string, entry: ReadEntry): void => {
      if (signatures.size >= MAX_READ_ENTRIES) throw new Error("Verified read exceeds its admitted inputs");
      const stat = entry.stat;
      if (stat !== undefined) admittedEntries?.set(entry.physical, verifiedFileIdentity(stat));
      signatures.set(lexical, JSON.stringify([entry.physical, stat === undefined ? null :
        [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)]));
    };
    const directory = await resolveRead(resolve(cwd), true);
    if (!directory.stat?.isDirectory()) return undefined;
    evidence = createPermissionPathEvidence(directory.physical, undefined, { inspectHostFiles: false, keyMaterialByName: true });
    if (!allowed([{ lexical: resolve(cwd), physical: directory.physical }])) return undefined;
    // Windows execution pins its cwd by volume serial and file id; the proof names the same directory in that form.
    const pinned = process.platform === "win32" ? captureShellWorkingDirectoryIdentity(directory.physical) : undefined;
    if (process.platform === "win32" && (!pinned || normalizeDriveLetter(pinned.realpath) !== normalizeDriveLetter(directory.physical)
      || pinned.ino !== directory.stat.ino)) return undefined;
    const identity = pinned ?? { realpath: directory.physical, dev: directory.stat.dev, ino: directory.stat.ino };
    let entries = 0;
    const walk = async (lexical: string, root: ReadEntry, target: VerifiedReadTarget): Promise<void> => {
      let level = [{ lexical, ...root }];
      for (let depth = 0; level.length > 0; depth++) {
        signal.throwIfAborted();
        entries += level.length;
        if (entries > MAX_READ_ENTRIES || depth > MAX_READ_DEPTH) throw new Error("Verified read exceeded the directory budget");
        // Share one synchronous policy decision per level. Every parent is admitted before it is opened.
        if (!allowed(level)) throw new Error("Verified read exceeds its admitted inputs");
        const next: typeof level = [];
        for (const entry of level) {
          const { lexical: path, stat } = entry;
          remember(path, entry);
          if (!stat) {
            if (depth !== 0 || !target.allowMissing) throw new Error("Verified read input disappeared");
            continue;
          }
          if (stat.isSymbolicLink()) {
            if (depth === 0 && target.followLeaf !== false || target.searchIgnores && IGNORE_FILES.has(basename(path))) {
              throw new Error("Verified read cannot prove this link");
            }
            continue;
          }
          if (stat.isFile()) {
            if (target.access === "content" && stat.nlink !== 1n) throw new Error("Verified read cannot identify a shared content input");
            continue;
          }
          if (!stat.isDirectory() || depth === 0 && target.depth === undefined && !target.allowMissing) throw new Error("Verified read requires a regular input");
          if (depth >= (target.depth ?? 0)) continue;
          signal.throwIfAborted();
          const children = await opendir(entry.physical);
          try {
            for (let child = await children.read(); child !== null; child = await children.read()) {
              if (target.skipDotEntries && child.name.startsWith(".")) continue;
              if (child.name === ".git" && skipRootGitMetadata && depth === 0) continue;
              if (child.name.toLowerCase() === ".git" && skipRootGitMetadata) throw new Error("Verified status does not visit nested repositories");
              if (target.searchIgnores && child.name === ".git" && depth > 0) throw new Error("Verified search does not visit nested repositories");
              if (entries + next.length >= MAX_READ_ENTRIES || depth >= MAX_READ_DEPTH) throw new Error("Verified read exceeded the directory budget");
              // Ignore rules can admit hidden names. Check the full traversal before granting native search.
              const physical = join(entry.physical, child.name);
              if (mountPoints.has(physical)) throw new Error("Verified traversal crosses a mount");
              const stat = await statPath(physical);
              if (stat?.dev !== root.stat?.dev) throw new Error("Verified traversal crosses a mount");
              next.push({ lexical: join(path, child.name), physical, stat });
            }
          } finally { await children.close(); }
        }
        level = next;
      }
    };
    for (const target of targets) {
      if (target.path.split("/").includes("..") || target.path.includes("\\") || containsReadControlCharacter(target.path)) return undefined;
      const lexical = resolve(cwd, target.path);
      const root = await resolveRead(lexical, target.followLeaf !== false, 0, skipRootGitMetadata && target.allowMissing === true);
      if (!root.stat || root.stat.isFile()) {
        if (target.depth !== undefined && !target.acceptFile) return undefined;
      } else if (root.stat.isDirectory() && target.depth === undefined && target.access === "content") return undefined;
      await walk(lexical, root, target);
      if (target.searchIgnores) {
        // Parent rules can influence traversal. Only local regular ignore files
        // and an ordinary metadata directory qualify.
        for (let parent = root.stat?.isDirectory() ? root.physical : dirname(root.physical); ; parent = dirname(parent)) {
          for (const name of IGNORE_FILES) {
            const path = join(parent, name);
            const stat = await statPath(path);
            if (!stat) continue;
            if (!stat.isFile() || stat.nlink !== 1n) return undefined;
            if (!allowed([{ lexical: path, physical: path }])) return undefined;
            remember(path, { physical: path, stat });
          }
          const git = join(parent, ".git");
          const metadata = await statPath(git);
          if (metadata !== undefined) {
            if (!metadata.isDirectory()) return undefined;
            const info = await resolveRead(join(git, "info"), false);
            const exclude = info.stat?.isDirectory() ? await resolveRead(join(git, "info", "exclude"), false) : undefined;
            if (info.stat && !info.stat.isDirectory()) return undefined;
            if (exclude?.stat !== undefined) {
              if (!exclude.stat.isFile() || exclude.stat.nlink !== 1n) return undefined;
              const lexical = join(git, "info", "exclude");
              if (!allowed([{ lexical, physical: exclude.physical }])) return undefined;
              remember(lexical, exclude);
            }
            break;
          }
          if (dirname(parent) === parent) break;
        }
      }
    }
    signal.throwIfAborted();
    const fingerprint = createHash("sha256").update(JSON.stringify([...signatures].sort())).digest("hex");
    return { cwd: identity, fingerprint, ...(admittedEntries === undefined ? {} : { admittedEntries }) };
  }
}
