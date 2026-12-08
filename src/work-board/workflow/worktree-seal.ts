import { type BigIntStats, lstatSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import type { HostGit } from "./host-git.js";
import { type NodeId, nodeIdOf, type OwnedDir } from "./owned-fs.js";
import { isRecordFilePath, type SeedEvidence, type SeedIdentity } from "./workspace-record.js";

const PATHSPEC_FILE = ["--pathspec-from-file=-", "--pathspec-file-nul"];
const DIFF_PATHS = ["--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z"];
const literalSpecs = (paths: string[]): string => paths.map(path => `:(literal)${path}\0`).join("");
type GitOutput = (args: readonly string[], call?: Parameters<HostGit["run"]>[2]) => Promise<string>;

function gitPaths(output: string): string[] {
  if (output === "") return [];
  if (!output.endsWith("\0")) throw new Error("Incomplete Git path list");
  return output.slice(0, -1).split("\0");
}

interface SeedLocations {
  foldsCase: boolean;
  names: Map<string, SeedIdentity["kind"]>;
  byLiveId?: Map<NodeId, string[]>;
}

function seedKindAt(parent: string, name: string, stat: BigIntStats | undefined, locations: SeedLocations | undefined): SeedIdentity["kind"] | undefined {
  const exact = locations?.names.get(name);
  if (exact !== undefined || !locations?.foldsCase || stat === undefined) return exact;
  // Let the filesystem resolve the recorded spelling, including its own Unicode rules.
  if (locations.byLiveId === undefined) {
    locations.byLiveId = new Map();
    for (const leaf of locations.names.keys()) {
      const id = nodeIdOf(join(parent, leaf));
      if (id === undefined) continue;
      const names = locations.byLiveId.get(id) ?? [];
      names.push(leaf);
      locations.byLiveId.set(id, names);
    }
  }
  const names = locations.byLiveId.get(`${stat.dev}:${stat.ino}`);
  if (names === undefined) return undefined;
  if (stat.isDirectory() || stat.nlink === 1n) return locations.names.get(names[0]);
  // Distinct hard links can share an ID. Resolve their actual names without following symbolic links.
  if (stat.isSymbolicLink()) throw new Error("The worktree seed location matches a multiply linked symbolic link");
  const spelling = basename(realpathSync.native(join(parent, name)));
  const leaf = names.find(candidate => basename(realpathSync.native(join(parent, candidate))) === spelling);
  return leaf === undefined ? undefined : locations.names.get(leaf);
}

/** Check each level before traversing it so neither seed check follows a directory link. */
function isSeedPath(stage: OwnedDir, path: string, seeds: ReadonlySet<string>, links: ReadonlySet<string>, locations: ReadonlyMap<NodeId, SeedLocations>): boolean {
  const parts = path.replace(/\/$/u, "").split("/");
  if (parts.some(part => part === "" || part === "." || part === "..") ||
      (process.platform === "win32" && !isRecordFilePath(parts.join("/")))) throw new Error("Invalid Git status path");
  let current = stage.path;
  let parentId = stage.id;
  for (const [index, part] of parts.entries()) {
    const next = join(current, part);
    const stat = lstatSync(next, { bigint: true, throwIfNoEntry: false });
    const last = index === parts.length - 1;
    const id = stat === undefined ? undefined : `${stat.dev}:${stat.ino}`;
    if (id !== undefined && (links.has(id) || (last && seeds.has(id)))) return true;
    const kind = seedKindAt(current, part, stat, locations.get(parentId));
    if (kind === "link" || (last && kind === "copy")) return true;
    if (id === undefined || !stat?.isDirectory()) return false;
    current = next;
    parentId = id;
  }
  return false;
}

export async function stageWorktreeChanges(stage: OwnedDir, evidence: SeedEvidence, git: GitOutput): Promise<void> {
  const seeds = new Set(evidence.entries.map(seed => seed.id));
  const links = new Set(evidence.entries.filter(seed => seed.kind === "link").map(seed => seed.id));
  const locations = new Map<NodeId, SeedLocations>();
  for (const seed of evidence.entries) {
    const parent = locations.get(seed.parentId) ?? { foldsCase: seed.foldsCase, names: new Map() };
    if (parent.foldsCase !== seed.foldsCase) throw new Error("Conflicting worktree name rules for a seed parent");
    parent.names.set(basename(seed.path), seed.kind);
    locations.set(seed.parentId, parent);
  }
  const isSeed = (path: string): boolean => isSeedPath(stage, path, seeds, links, locations);
  // Enumerate worktree changes without staging them. NUL delimiters preserve Git's exact path spelling.
  const candidates = gitPaths(await git(["ls-files", "--others", "--modified", "--deleted", "--exclude-standard", "--deduplicate", "-z"], { exact: true }));
  const deleted = new Set(gitPaths(await git(["diff-files", "--diff-filter=D", ...DIFF_PATHS], { exact: true })));
  const staged = seeds.size === 0 ? [] : gitPaths(await git(["diff", "--cached", ...DIFF_PATHS, "HEAD"], { exact: true }));
  stage.check();
  const reset = staged.filter(isSeed);
  const remove: string[] = [];
  const add: string[] = [];
  for (const path of candidates) {
    if (isSeed(path)) continue;
    if (deleted.has(path)) remove.push(path);
    else add.push(path);
  }
  if (reset.length) await git(["reset", "-q", "HEAD", ...PATHSPEC_FILE], { stdin: literalSpecs(reset) });
  // A deleted file may have become a directory. Remove its exact index entry without recursively adding that directory.
  if (remove.length) await git(["update-index", "--force-remove", "-z", "--stdin"], { stdin: remove.map(path => `${path}\0`).join("") });
  if (add.length) await git(["add", "-A", ...PATHSPEC_FILE], { stdin: literalSpecs(add) });
}
