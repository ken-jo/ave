import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { WorktreeSeedFailure } from "../../shared/worktree-seed-failure.js";
import type { HostGit } from "./host-git.js";
import type { NodeId, OwnedDir } from "./owned-fs.js";
import { isRecordFilePath, type SeedEvidence } from "./workspace-record.js";
import { reachableIn } from "./worktree-seed.js";

const PATHSPEC_FILE = ["--pathspec-from-file=-", "--pathspec-file-nul"];
const DIFF_PATHS = ["--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z"];
type GitOutput = (args: readonly string[], call?: Parameters<HostGit["run"]>[2]) => Promise<string>;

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
export async function stageWorktreeChanges(stage: OwnedDir, evidence: SeedEvidence, git: GitOutput,
  ignoredInRun: (paths: readonly string[]) => Promise<ReadonlySet<string>>): Promise<WorktreeSeedFailure[]> {
  const reachable = evidence.entries.map(seed => seed.path).filter(path => reachableIn(stage, path));
  const stillIgnored = await ignoredInRun(reachable);
  const excluded = new Set(reachable.filter(path => !stillIgnored.has(path)));

  const seeds = new Map(evidence.entries.map(seed => [seed.id, seed.kind]));
  // What now stands at a recorded spelling and is not the seed itself: a replacement, or output written there.
  const locations = new Set<NodeId>();
  for (const seed of evidence.entries) {
    const ids = pathIds(stage, seed.path);
    const leaf = ids.length === seed.path.split("/").length ? ids.at(-1) : undefined;
    if (leaf !== undefined && !seeds.has(leaf)) locations.add(leaf);
  }
  const candidates = gitPaths(await git(["ls-files", "--others", "--modified", "--deleted", "--exclude-standard", "--deduplicate", "-z"], { exact: true }));
  const staged = gitPaths(await git(["diff", "--cached", ...DIFF_PATHS, "HEAD"], { exact: true }));
  stage.check();
  const failures: WorktreeSeedFailure[] = [];
  for (const listed of new Set([...candidates, ...staged])) {
    // Git lists an untracked nested repository as a folder, with a trailing slash.
    const path = listed.replace(/\/$/u, "");
    const ids = pathIds(stage, path);
    const last = path.split("/").length - 1;
    const at = ids.findIndex((id, index) => locations.has(id) || seeds.get(id) === "link" || (index === last && seeds.has(id)));
    if (at === -1) continue;
    const held = path.split("/").slice(0, at + 1).join("/");
    excluded.add(held);
    if (locations.has(ids[at]) && !failures.some(failure => failure.path === held)) {
      failures.push({ kind: "output", code: "seed-location-output-omitted", path: held });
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
  // The add matched every exclude as given, or this refuses the seal before anything is committed.
  if (gitPaths(await git(["diff", "--cached", ...DIFF_PATHS, "HEAD"], { exact: true })).some(isExcluded)) {
    throw new Error("A held-out seed path was staged");
  }
  return failures;
}
