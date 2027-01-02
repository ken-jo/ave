// Rule `realhome-linked-gitdir` (docs/architecture/permission-decision-tree.md): a linked git worktree's `.git` is a gitfile naming
// `<common>/worktrees/<name>`. A container that grants only the project root cannot read either, so git refuses the worktree.
// An approved root whose gitfile, backlink and commondir agree gets read-only grants for those two directories, derived per launch.
import { closeSync, constants, fstatSync, readSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, normalize, parse, resolve } from "node:path";
import { admitLocalPath, admitLocalRoute, localFs, withLiveLookups, withLocalityDecision } from "../shared/local-path-io.js";
import { policyHomeAnchors } from "../shared/policy-home.js";
import { tryNativeRealpath } from "../shared/shell-filesystem-path.js";
import { isWindowsNetworkOrDevicePath } from "../shared/shell-native-path.js";
import { isOrdinaryFileHandle, verifiedFileIdentity } from "../shared/verified-file-identity.js";

type LinkedGitdirRefusal =
  | "no-gitfile" | "gitfile-unreadable" | "device-path" | "link-in-chain" | "not-worktree-gitdir" | "backlink-mismatch" | "commondir-mismatch"
  | "common-not-git" | "common-too-broad";

export type LinkedGitdirVerdict =
  | { readonly ok: true; readonly gitdir: string; readonly common: string }
  | { readonly ok: false; readonly reason: LinkedGitdirRefusal };

const MAX_LINK_FILE_BYTES = 4096;

class Refused extends Error {
  constructor(readonly reason: LinkedGitdirRefusal) { super(reason); }
}

function pathKey(path: string): string {
  const normalized = normalize(path).replace(/(?<=[^\\/:])[\\/]+$/u, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function atOrUnder(path: string, root: string): boolean {
  const child = pathKey(path);
  const parent = pathKey(root);
  return child === parent || child.startsWith(/[\\/]$/u.test(parent) ? parent : `${parent}${process.platform === "win32" ? "\\" : "/"}`);
}

/** The native spelling of an existing entry reached with no link, junction or alias on the way, or a refusal. */
function canonicalWithoutLinks(path: string, missing: LinkedGitdirRefusal): string {
  if (isWindowsNetworkOrDevicePath(path)) throw new Refused("device-path");
  let route: ReturnType<typeof admitLocalRoute>;
  try { route = admitLocalRoute(path); }
  catch (error) { throw new Refused((error as { code?: unknown }).code === "ENETWORKSHAREPATH" ? "device-path" : missing); }
  if (route.followedLink) throw new Refused("link-in-chain");
  const named = localFs.lstat(admitLocalPath(path));
  if (named === undefined) throw new Refused(missing);
  if (named.isSymbolicLink()) throw new Refused("link-in-chain");
  let real: string;
  try { real = localFs.realpathNative(route.verdict); }
  catch { throw new Refused(missing); }
  if (pathKey(real) !== pathKey(path)) throw new Refused("link-in-chain");
  return real;
}

/** A drive root, any policy home anchor or anything above one is never granted as a common dir. */
function tooBroadForCommon(common: string): boolean {
  if (pathKey(common) === pathKey(parse(common).root)) return true;
  let anchors: string[];
  try { anchors = [homedir(), ...policyHomeAnchors()]; }
  catch { return true; }
  return anchors.some((home) => [home, tryNativeRealpath(home) ?? home].some((profile) => atOrUnder(profile, common)));
}

/** A git directory has a HEAD file and objects and refs directories, none of them links. */
function hasGitDirShape(common: string): boolean {
  const kind = (name: string) => localFs.lstat(admitLocalPath(join(common, name)));
  return kind("HEAD")?.isFile() === true && kind("objects")?.isDirectory() === true && kind("refs")?.isDirectory() === true;
}

/** The one path line of a small regular file, resolved against `base`. */
function readPathFile(path: string, base: string, prefix: string, invalid: LinkedGitdirRefusal, admitted?: (path: string, stat: BigIntStats) => boolean): string {
  const file = canonicalWithoutLinks(path, invalid);
  const named = localFs.lstatBigint(admitLocalPath(file));
  if (!named?.isFile() || admitted?.(file, named) === false) throw new Refused(invalid);
  const identity = verifiedFileIdentity(named);
  let descriptor: number | undefined;
  let text: string;
  try {
    descriptor = withLiveLookups(() =>
      localFs.open(admitLocalRoute(file).verdict, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)));
    const opened = fstatSync(descriptor, { bigint: true });
    if (!isOrdinaryFileHandle(descriptor, opened) || verifiedFileIdentity(opened) !== identity
      || opened.size > BigInt(MAX_LINK_FILE_BYTES)) throw new Refused(invalid);
    const bytes = Buffer.alloc(Number(opened.size));
    let filled = 0;
    while (filled < bytes.length) {
      const read = readSync(descriptor, bytes, filled, bytes.length - filled, filled);
      if (read === 0) throw new Refused(invalid);
      filled += read;
    }
    if (verifiedFileIdentity(fstatSync(descriptor, { bigint: true })) !== identity) throw new Refused(invalid);
    text = bytes.toString("utf8");
  } catch (error) {
    throw error instanceof Refused ? error : new Refused(invalid);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
  const line = /^([^\r\n]+)\r?\n?$/u.exec(text)?.[1];
  if (line === undefined || !line.startsWith(prefix)) throw new Refused(invalid);
  const spelled = line.slice(prefix.length).trim();
  if (spelled === "" || spelled.includes("\0")) throw new Refused(invalid);
  if (isWindowsNetworkOrDevicePath(spelled)) throw new Refused("device-path");
  return resolve(base, spelled);
}

/** Validate the linked-worktree chain of one approved root, comparing real paths. */
export function validateLinkedWorktreeGitdir(root: string, options?: { readonly candidateOnly: true } | {
  readonly expectedCommon: string;
  readonly admitted: (path: string, stat: BigIntStats) => boolean;
}): LinkedGitdirVerdict {
  try {
    return withLocalityDecision(() => {
      const realRoot = canonicalWithoutLinks(root, "no-gitfile");
      const gitfile = join(realRoot, ".git");
      const entry = localFs.lstat(admitLocalPath(gitfile));
      if (entry === undefined || entry.isDirectory()) throw new Refused("no-gitfile");
      if (entry.isSymbolicLink()) throw new Refused("link-in-chain");
      const spelledGitdir = readPathFile(gitfile, realRoot, "gitdir: ", "gitfile-unreadable");
      if (pathKey(basename(dirname(spelledGitdir))) !== "worktrees") {
        throw new Refused("not-worktree-gitdir");
      }
      const common = canonicalWithoutLinks(dirname(dirname(spelledGitdir)), "not-worktree-gitdir");
      if (tooBroadForCommon(common)) throw new Refused("common-too-broad");
      if (options && "candidateOnly" in options) return { ok: true as const, gitdir: spelledGitdir, common };
      if (options && common !== options.expectedCommon) throw new Refused("commondir-mismatch");
      const gitdir = canonicalWithoutLinks(spelledGitdir, "not-worktree-gitdir");
      if (localFs.lstat(admitLocalPath(gitdir))?.isDirectory() !== true || dirname(dirname(gitdir)) !== common) {
        throw new Refused("not-worktree-gitdir");
      }
      const backlink = canonicalWithoutLinks(readPathFile(join(gitdir, "gitdir"), gitdir, "", "backlink-mismatch", options?.admitted), "backlink-mismatch");
      if (pathKey(backlink) !== pathKey(gitfile)) throw new Refused("backlink-mismatch");
      const commondir = canonicalWithoutLinks(readPathFile(join(gitdir, "commondir"), gitdir, "", "commondir-mismatch", options?.admitted), "commondir-mismatch");
      if (pathKey(commondir) !== pathKey(common) || localFs.lstat(admitLocalPath(commondir))?.isDirectory() !== true) {
        throw new Refused("commondir-mismatch");
      }
      if (!hasGitDirShape(common)) throw new Refused("common-not-git");
      return { ok: true as const, gitdir, common };
    });
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason };
    return { ok: false, reason: "gitfile-unreadable" };
  }
}

/**
 * Read-only grants for the linked worktrees of `roots`: each valid worktree's gitdir and common dir. A common dir at or under an
 * approved root is already reachable there and gets no nested grant.
 */
export function linkedWorktreeGitReads(roots: readonly string[],
  onVerified?: (worktree: string, gitdir: string, common: string) => void): string[] {
  const approved = withLocalityDecision(() => roots.flatMap((root) => [root, tryNativeRealpath(root) ?? root]));
  const reads: string[] = [];
  for (const root of roots) {
    const verdict = validateLinkedWorktreeGitdir(root);
    if (!verdict.ok) continue;
    if (onVerified !== undefined) {
      const physical = tryNativeRealpath(root);
      if (physical !== undefined) onVerified(physical, verdict.gitdir, verdict.common);
    }
    if (approved.some((covering) => atOrUnder(verdict.common, covering))) continue;
    for (const path of [verdict.gitdir, verdict.common]) {
      if (!reads.some((seen) => pathKey(seen) === pathKey(path))) reads.push(path);
    }
  }
  return reads;
}

/** What a commit in linked worktrees writes in their main repositories. */
export interface LinkedWorktreeGitWrites {
  readonly paths: readonly string[];
  readonly repositories: readonly { readonly gitdir: string; readonly common: string }[];
  /** Throws when a worktree, its main repository or one of the folders is no longer what was admitted. */
  verify(): void;
}

const REQUIRED_COMMIT_FOLDERS = ["objects", "refs/heads"] as const;
/** Absent until the first log of a branch is written, and where logs are switched off. */
const BRANCH_LOG_FOLDER = "logs/refs/heads";

function commitFolders(root: string): { readonly folders: readonly string[]; readonly identity: string; readonly gitdir: string; readonly common: string } | undefined {
  const verdict = validateLinkedWorktreeGitdir(root);
  if (!verdict.ok) return undefined;
  const { gitdir, common } = verdict;
  try {
    return withLocalityDecision(() => {
      const names = [...REQUIRED_COMMIT_FOLDERS, BRANCH_LOG_FOLDER].map((name) => join(common, name));
      // Linux closes the names in this folder only as long as it is no link.
      const information = join(common, "objects", "info");
      if (localFs.lstat(admitLocalPath(information)) !== undefined) canonicalWithoutLinks(information, "common-not-git");
      const folders = [gitdir, ...names.filter((path, index) => index < REQUIRED_COMMIT_FOLDERS.length || localFs.lstat(admitLocalPath(path)) !== undefined)];
      const identity = folders.map((path) => {
        const real = canonicalWithoutLinks(path, "common-not-git");
        const entry = localFs.lstat(admitLocalPath(real));
        if (entry?.isDirectory() !== true) throw new Refused("common-not-git");
        return [real, String(entry.dev), String(entry.ino)];
      });
      return { folders: identity.map(([real = ""]) => real), identity: JSON.stringify(identity), gitdir, common };
    });
  } catch { return undefined; }
}

/**
 * Write grants for a commit in the linked worktrees among `roots` whose main repository lies outside all of them (owner decision
 * 2027-01-01). One folder that is a link, missing or not `admitted` keeps all folders of that worktree closed.
 */
export function linkedWorktreeGitWrites(roots: readonly string[], admitted: (path: string) => boolean): LinkedWorktreeGitWrites | undefined {
  const approved = withLocalityDecision(() => roots.flatMap((root) => [root, tryNativeRealpath(root) ?? root]));
  const worktrees = [...new Set(roots)].flatMap((root) => {
    const found = commitFolders(root);
    return found === undefined || approved.some((covering) => atOrUnder(found.common, covering)) || !found.folders.every(admitted) ? [] : [{ root, ...found }];
  });
  if (worktrees.length === 0) return undefined;
  return {
    paths: [...new Set(worktrees.flatMap(({ folders }) => folders))],
    repositories: worktrees,
    verify() {
      for (const { root, identity } of worktrees) {
        if (commitFolders(root)?.identity !== identity) throw new Error("The linked worktree or its main repository changed before the command started");
      }
    },
  };
}

export function readWorktreeGitfile(root: string): string {
  return readPathFile(join(root, ".git"), root, "gitdir: ", "gitfile-unreadable");
}
