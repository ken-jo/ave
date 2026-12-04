import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, open, opendir, readlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { createPermissionPathEvidence } from "../sensitive-paths.js";
import type { ShellWorkingDirectoryIdentity } from "../shell-working-directory-identity.js";
import { containsReadControlCharacter, type VerifiedReadTarget } from "./verified-local-read-argv.js";

const MAX_READ_ENTRIES = 4096;
const MAX_READ_DEPTH = 32;
const MAX_MOUNT_TABLE_BYTES = 1024 * 1024;
const LINUX_LOCAL_FILESYSTEMS = new Set(["ext2", "ext3", "ext4", "xfs", "btrfs", "f2fs", "zfs", "tmpfs"]);
const DARWIN_LOCAL_FILESYSTEMS = new Set(["apfs", "hfs", "msdos", "exfat", "ufs"]);
const IGNORE_FILES = new Set([".gitignore", ".ignore", ".rgignore"]);

interface Mount { path: string; local: boolean }
interface ReadEntry { physical: string; stat?: BigIntStats }

export interface VerifiedReadInputs {
  readonly cwd: ShellWorkingDirectoryIdentity;
  readonly fingerprint: string;
}

export type VerifyReadPath = (lexical: string, physical: string) => boolean;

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
export async function inspectVerifiedReadInputs(cwd: string, targets: readonly VerifiedReadTarget[], canRead?: VerifyReadPath,
  callerSignal?: AbortSignal, skipRootGitMetadata = false): Promise<VerifiedReadInputs | undefined> {
  const budget = AbortSignal.timeout(TOOL_TIMEOUT_POLICY.verifiedReadInspectionMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, budget]) : budget;
  try {
    const mounts = await mountTable(signal);
    if (mounts.length === 0) return undefined;
    const mountPoints = new Set(mounts.map(mount => mount.path));
    let evidence = createPermissionPathEvidence(cwd, undefined, { inspectHostFiles: false, keyMaterialByName: true });
    const allowed = (lexical: string, physical: string) => {
      const policy = evidence({ lexical, canonical: physical, effect: "read" });
      return !policy.admissionDenial && !policy.protectedControl && !policy.secret && !policy.projectEscape && (canRead?.(lexical, physical) ?? true);
    };
    const signatures = new Map<string, string>();
    const statPath = async (path: string): Promise<BigIntStats | undefined> => {
      signal?.throwIfAborted();
      if (!isLocal(path, mounts)) throw new Error("Verified read requires a local filesystem");
      try {
        return await lstat(path, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return undefined;
      }
    };
    const resolveRead = async (path: string, followLeaf: boolean, hops = 0, projectMissing = false): Promise<ReadEntry> => {
      if (hops > MAX_READ_DEPTH) throw new Error("Verified read exceeded the link limit");
      const pieces = path.split("/").filter(Boolean);
      if (pieces.length > MAX_READ_DEPTH) throw new Error("Verified read exceeded the path limit");
      let physical = "/";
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
          const destination = [isAbsolute(link) ? link : `${parent}/${link}`, ...pieces.slice(index + 1)].join("/");
          return resolveRead(destination, followLeaf, hops + 1, projectMissing);
        }
      }
      return { physical, stat };
    };
    const remember = (lexical: string, entry: ReadEntry): void => {
      if (!allowed(lexical, entry.physical) || signatures.size >= MAX_READ_ENTRIES) throw new Error("Verified read exceeds its admitted inputs");
      const stat = entry.stat;
      signatures.set(lexical, JSON.stringify([entry.physical, stat === undefined ? null :
        [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)]));
    };
    const directory = await resolveRead(resolve(cwd), true);
    if (!directory.stat?.isDirectory()) return undefined;
    evidence = createPermissionPathEvidence(directory.physical, undefined, { inspectHostFiles: false, keyMaterialByName: true });
    if (!allowed(resolve(cwd), directory.physical)) return undefined;
    const identity = { realpath: directory.physical, dev: directory.stat.dev, ino: directory.stat.ino };
    let entries = 0;
    const walk = async (path: string, entry: ReadEntry, target: VerifiedReadTarget, depth: number, device: bigint | undefined): Promise<void> => {
      if (++entries > MAX_READ_ENTRIES || depth > MAX_READ_DEPTH) throw new Error("Verified read exceeded the directory budget");
      remember(path, entry);
      const stat = entry.stat;
      if (!stat) {
        if (depth !== 0 || !target.allowMissing) throw new Error("Verified read input disappeared");
        return;
      }
      if (stat.isSymbolicLink()) {
        if (depth === 0 && target.followLeaf !== false || target.searchIgnores && IGNORE_FILES.has(basename(path))) {
          throw new Error("Verified read cannot prove this link");
        }
        return;
      }
      if (stat.isFile()) {
        if (target.access === "content" && stat.nlink !== 1n) throw new Error("Verified read cannot identify a shared content input");
        return;
      }
      if (!stat.isDirectory() || depth === 0 && target.depth === undefined && !target.allowMissing) throw new Error("Verified read requires a regular input");
      if (depth >= (target.depth ?? 0)) return;
      const children = await opendir(entry.physical);
      try {
        for (let child = await children.read(); child !== null; child = await children.read()) {
          if (target.skipDotEntries && child.name.startsWith(".")) continue;
          if (child.name === ".git" && skipRootGitMetadata && depth === 0) continue;
          if (child.name.toLowerCase() === ".git" && skipRootGitMetadata) throw new Error("Verified status does not visit nested repositories");
          if (target.searchIgnores && child.name === ".git" && depth > 0) throw new Error("Verified search does not visit nested repositories");
          // Ignore rules can admit hidden names. Check the full traversal before granting native search.
          const physical = join(entry.physical, child.name);
          if (mountPoints.has(physical)) throw new Error("Verified traversal crosses a mount");
          const stat = await statPath(physical);
          if (stat?.dev !== device) throw new Error("Verified traversal crosses a mount");
          await walk(join(path, child.name), { physical, stat }, target, depth + 1, device);
        }
      } finally { await children.close(); }
    };
    for (const target of targets) {
      if (target.path.split("/").includes("..") || target.path.includes("\\") || containsReadControlCharacter(target.path)) return undefined;
      const lexical = resolve(cwd, target.path);
      const root = await resolveRead(lexical, target.followLeaf !== false, 0, skipRootGitMetadata && target.allowMissing === true);
      if (!root.stat || root.stat.isFile()) {
        if (target.depth !== undefined && !target.acceptFile) return undefined;
      } else if (root.stat.isDirectory() && target.depth === undefined && target.access === "content") return undefined;
      await walk(lexical, root, target, 0, root.stat?.dev);
      if (target.searchIgnores) {
        // Parent rules can influence traversal. Only local regular ignore files
        // and an ordinary metadata directory qualify.
        for (let parent = root.stat?.isDirectory() ? root.physical : dirname(root.physical); ; parent = dirname(parent)) {
          for (const name of IGNORE_FILES) {
            const path = join(parent, name);
            const stat = await statPath(path);
            if (!stat) continue;
            if (!stat.isFile() || stat.nlink !== 1n) return undefined;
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
              remember(join(git, "info", "exclude"), exclude);
            }
            break;
          }
          if (dirname(parent) === parent) break;
        }
      }
    }
    const fingerprint = createHash("sha256").update(JSON.stringify([...signatures].sort())).digest("hex");
    return { cwd: identity, fingerprint };
  } catch {
    return undefined;
  }
}
