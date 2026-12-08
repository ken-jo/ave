import { closeSync, constants, futimesSync, lstatSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorktreeSeedFailure } from "../../shared/worktree-seed-failure.js";
import type { HostGit } from "./host-git.js";
import type { NodeId, OwnedDir } from "./owned-fs.js";
import { isRecordFilePath, type SeedIdentity } from "./workspace-record.js";
import { reachableIn } from "./worktree-seed.js";

const PATHSPEC_FILE = ["--pathspec-from-file=-", "--pathspec-file-nul"];
const DIFF_PATHS = ["--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z"];
type GitOutput = (args: readonly string[], call?: Parameters<HostGit["run"]>[2]) => Promise<string>;
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

/** Git owns the pack installation. Keep the real index locked until every object it needs is readable there. */
export async function withPrivateStageIndex(
  scratch: OwnedDir, admin: OwnedDir, shared: OwnedDir, git: GitOutput, drivers: readonly string[],
  stage: (git: GitOutput) => Promise<WorktreeSeedFailure[]>,
): Promise<WorktreeSeedFailure[]> {
  const objects = scratch.make("objects");
  const lock = admin.createFile("index.lock");
  let lockOpen = true;
  try {
    const initial = admin.readFile("index");
    if (initial !== undefined) {
      // A fresh timestamp could make Git trust an ambiguous cached stat entry. Round down so the copy is never newer.
      const indexTime = Math.floor(lstatSync(join(admin.path, "index")).mtimeMs / 1_000);
      const copy = scratch.createFile("index");
      try {
        writeFileSync(copy.fd, initial);
        futimesSync(copy.fd, indexTime, indexTime);
      } finally { closeSync(copy.fd); }
    }
    const staging = { index: join(scratch.path, "index"), alternate: shared.path };
    const check = () => {
      scratch.check();
      objects.check();
      shared.check();
      if (admin.entryId("index.lock", "single-link-file") !== lock.id) throw new Error("The stage index lock changed");
    };
    const privateGit: GitOutput = (args, call) => {
      check();
      return git(args, { ...call, staging, objectDirectory: objects.path, drivers: [...drivers, "-c", "core.splitIndex=false", "-c", "pack.packSizeLimit=0"],
        canLaunch: () => { check(); return true; } });
    };
    const failures = await stage(privateGit);
    const index = scratch.readFile("index");
    if (index === undefined) {
      // An empty worktree can have no index, even after a successful add.
      if (initial === undefined) return failures;
      throw new Error("The private stage index disappeared");
    }
    writeFileSync(lock.fd, index);

    // A plain add writes loose objects. Pack exactly that private store's objects, with no walk through the shared history.
    const ids = objects.list().flatMap(prefix => {
      if (prefix === "info" || prefix === "pack") return [];
      if (!/^[a-f0-9]{2}$/u.test(prefix)) throw new Error("Unexpected entry in the stage object store");
      const fanout = objects.existing(prefix);
      if (fanout === undefined) throw new Error("The stage object directory changed");
      return fanout.list().map(suffix => {
        const id = prefix + suffix;
        if (!OBJECT_ID.test(id)) throw new Error("Invalid stage object name");
        return id;
      });
    });
    if (ids.length > 0) {
      const hash = (await privateGit(["pack-objects", "--quiet", join(scratch.path, "seal")], { stdin: `${ids.join("\n")}\n` })).trim();
      if (!OBJECT_ID.test(hash)) throw new Error("Git did not write the stage object pack");
      const pack = openSync(join(scratch.path, `seal-${hash}.pack`), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        await git(["index-pack", "--stdin"], { stdinFd: pack, objectDirectory: shared.path, canLaunch: () => { check(); return true; } });
      } finally { closeSync(pack); }
    }
    check();
    closeSync(lock.fd);
    lockOpen = false;
    admin.replaceFileFrom("index", admin, "index.lock", lock.id, check);
    return failures;
  } finally {
    // Windows requires a closed descriptor for the replacement. A failed publication leaves only our own lock to remove.
    if (lockOpen) closeSync(lock.fd);
    if (admin.entryId("index.lock") === lock.id) await admin.remove("index.lock");
  }
}

function gitPaths(output: string): string[] {
  if (output === "") return [];
  if (!output.endsWith("\0")) throw new Error("Incomplete Git path list");
  return output.slice(0, -1).split("\0");
}

/** Identities along a path, without traversing symlinks or junctions. The walk stops at the first entry that is not a directory. */
function pathIds(stage: OwnedDir, path: string): NodeId[] {
  const parts = path.split("/");
  if (parts.some(part => part === "" || part === "." || part === "..") ||
      (process.platform === "win32" && !isRecordFilePath(path))) throw new Error("Invalid Git status path");
  const ids: NodeId[] = [];
  let current = stage.path;
  for (const part of parts) {
    current = join(current, part);
    const stat = lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) break;
    ids.push(`${stat.dev}:${stat.ino}`);
    if (!stat.isDirectory()) break;
  }
  return ids;
}

/**
 * Stage the changes of a passed stage that was seeded, with `git add -A` as for any stage. Seeds are chosen only where the stage's own committed rules ignore them, so the
 * add passes them over by itself. Two things can still put seed bytes in its way, and each is held out by an exclude pathspec:
 * - the stage changed a `.gitignore` file, so a recorded spelling is no longer ignored (`ignoredInRun` asks the stage's rules again);
 * - Git lists a seed under another name: a rename, a hard link, a link entry a directory-only rule does not match, or a case or
 *   Unicode spelling the file system resolves to a recorded location although Git's name rules keep them apart. Only the file
 *   system can tell these, so each listed path is compared with the seeds' identities and with what now stands at each recorded spelling.
 * Every exclude is a recorded spelling or a prefix of a path Git listed, with directories and no links above it, so Git matches it as given.
 */
export async function stageWorktreeChanges(stage: OwnedDir, entries: readonly SeedIdentity[], git: GitOutput,
  ignoredInRun: (paths: readonly string[]) => Promise<ReadonlySet<string>>): Promise<WorktreeSeedFailure[]> {
  const reachable = entries.map(seed => seed.path).filter(path => reachableIn(stage, path));
  const stillIgnored = await ignoredInRun(reachable);
  const excluded = new Set(reachable.filter(path => !stillIgnored.has(path)));

  const seeds = new Map(entries.map(seed => [seed.id, seed.kind]));
  // What now stands at a recorded spelling and is not the seed itself: a replacement, or output written there.
  function seedLocations(): Set<NodeId> {
    const locations = new Set<NodeId>();
    for (const seed of entries) {
      const ids = pathIds(stage, seed.path);
      const leaf = ids.length === seed.path.split("/").length ? ids.at(-1) : undefined;
      if (leaf !== undefined && !seeds.has(leaf)) locations.add(leaf);
    }
    return locations;
  }
  function heldPrefix(path: string, ids: readonly NodeId[], locations: ReadonlySet<NodeId>): { path: string; replacement: boolean } | undefined {
    const parts = path.split("/");
    const at = ids.findIndex((id, index) => locations.has(id) || seeds.get(id) === "link" || (index === parts.length - 1 && seeds.has(id)));
    return at === -1 ? undefined : { path: parts.slice(0, at + 1).join("/"), replacement: locations.has(ids[at]) };
  }
  const locations = seedLocations();
  const candidates = gitPaths(await git(["ls-files", "--others", "--modified", "--deleted", "--exclude-standard", "--deduplicate", "-z"], { exact: true }));
  const staged = gitPaths(await git(["diff", "--cached", ...DIFF_PATHS, "HEAD"], { exact: true }));
  stage.check();
  const failures: WorktreeSeedFailure[] = [];
  for (const listed of new Set([...candidates, ...staged])) {
    // Git lists an untracked nested repository as a folder, with a trailing slash.
    const path = listed.replace(/\/$/u, "");
    const held = heldPrefix(path, pathIds(stage, path), locations);
    if (held === undefined) continue;
    excluded.add(held.path);
    if (held.replacement && !failures.some(failure => failure.path === held.path)) {
      failures.push({ kind: "output", code: "seed-location-output-omitted", path: held.path });
    }
  }

  const isExcluded = (path: string): boolean => {
    for (let index = path.indexOf("/"); index !== -1; index = path.indexOf("/", index + 1)) {
      if (excluded.has(path.slice(0, index))) return true;
    }
    return excluded.has(path);
  };
  const reset = staged.filter(isExcluded);
  if (reset.length) await git(["reset", "-q", "HEAD", ...PATHSPEC_FILE], { stdin: reset.map(path => `:(literal)${path}\0`).join("") });
  if (excluded.size === 0) await git(["add", "-A"]);
  else await git(["add", "-A", ...PATHSPEC_FILE], { stdin: `.\0${[...excluded].map(path => `:(exclude,literal)${path}\0`).join("")}` });
  const published = gitPaths(await git(["diff", "--cached", ...DIFF_PATHS, "HEAD"], { exact: true }));
  const added = new Set(gitPaths(await git(["diff", "--cached", "--diff-filter=A", ...DIFF_PATHS, "HEAD"], { exact: true })));
  // A tracked file can be changed even if a rule now ignores its name. Newly added paths have no such exception.
  const ignored = await ignoredInRun(published.filter(path => reachableIn(stage, path)));
  stage.check();
  for (const location of seedLocations()) locations.add(location);
  for (const path of published) {
    const ids = pathIds(stage, path);
    if (added.has(path) && ids.length !== path.split("/").length) throw new Error("A staged addition disappeared");
    if (isExcluded(path) || (added.has(path) && ignored.has(path)) || heldPrefix(path, ids, locations) !== undefined) {
      throw new Error("A held-out seed path was staged");
    }
  }
  return failures;
}
