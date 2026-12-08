import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { HostGit } from "./host-git.js";
import type { OwnedDir } from "./owned-fs.js";
import { isRecordFilePath, type SeedEvidence } from "./workspace-record.js";

const PATHSPEC_FILE = ["--pathspec-from-file=-", "--pathspec-file-nul"];
const DIFF_PATHS = ["--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z"];
const literalSpecs = (paths: string[]): string => paths.map(path => `:(literal)${path}\0`).join("");
type GitOutput = (args: readonly string[], call?: Parameters<HostGit["run"]>[2]) => Promise<string>;

function gitPaths(output: string): string[] {
  if (output === "") return [];
  if (!output.endsWith("\0")) throw new Error("Incomplete Git path list");
  return output.slice(0, -1).split("\0");
}

/** Find seed identities without traversing a directory link, including when its parent has another spelling. */
function isSeedPath(stage: OwnedDir, path: string, seeds: ReadonlySet<string>, links: ReadonlySet<string>): boolean {
  const parts = path.replace(/\/$/u, "").split("/");
  if (parts.some(part => part === "" || part === "." || part === "..") ||
      (process.platform === "win32" && !isRecordFilePath(parts.join("/")))) throw new Error("Invalid Git status path");
  let current = stage.path;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const stat = lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) return false;
    const id = `${stat.dev}:${stat.ino}`;
    if (links.has(id) || (index === parts.length - 1 && seeds.has(id))) return true;
    if (!stat.isDirectory()) return false;
  }
  return false;
}

export async function stageWorktreeChanges(stage: OwnedDir, evidence: SeedEvidence, git: GitOutput): Promise<void> {
  const seeds = new Set(evidence.entries.map(seed => seed.id));
  const links = new Set(evidence.entries.filter(seed => seed.kind === "link").map(seed => seed.id));
  // Enumerate worktree changes without staging them. NUL delimiters preserve Git's exact path spelling.
  const candidates = gitPaths(await git(["ls-files", "--others", "--modified", "--deleted", "--exclude-standard", "--deduplicate", "-z"], { exact: true }));
  const deleted = new Set(gitPaths(await git(["diff-files", "--diff-filter=D", ...DIFF_PATHS], { exact: true })));
  const staged = seeds.size === 0 ? [] : gitPaths(await git(["diff", "--cached", ...DIFF_PATHS, "HEAD"], { exact: true }));
  stage.check();
  const reset = staged.filter(path => isSeedPath(stage, path, seeds, links));
  const remove: string[] = [];
  const add: string[] = [];
  for (const path of candidates) {
    if (isSeedPath(stage, path, seeds, links)) continue;
    if (deleted.has(path)) remove.push(path);
    else add.push(path);
  }
  if (reset.length) await git(["reset", "-q", "HEAD", ...PATHSPEC_FILE], { stdin: literalSpecs(reset) });
  // A deleted file may have become a directory. Remove its exact index entry without recursively adding that directory.
  if (remove.length) await git(["update-index", "--force-remove", "-z", "--stdin"], { stdin: remove.map(path => `${path}\0`).join("") });
  if (add.length) await git(["add", "-A", ...PATHSPEC_FILE], { stdin: literalSpecs(add) });
}
