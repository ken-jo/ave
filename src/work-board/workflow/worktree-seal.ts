import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { WorktreeSeedFailure } from "../../shared/worktree-seed-failure.js";
import type { HostGit } from "./host-git.js";
import type { NodeId, OwnedDir } from "./owned-fs.js";
import { isRecordFilePath, type SeedEvidence, type SeedIdentity } from "./workspace-record.js";
import type { SourceGit } from "./worktree-seed.js";

const PATHSPEC_FILE = ["--pathspec-from-file=-", "--pathspec-file-nul"];
const DIFF_PATHS = ["--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z"];
const literalSpecs = (paths: string[]): string => paths.map(path => `:(literal)${path}\0`).join("");
type GitOutput = (args: readonly string[], call?: Parameters<HostGit["run"]>[2]) => Promise<string>;

function gitPaths(output: string): string[] {
  if (output === "") return [];
  if (!output.endsWith("\0")) throw new Error("Incomplete Git path list");
  return output.slice(0, -1).split("\0");
}

async function sourceIgnored(paths: ReadonlySet<string>, git: SourceGit): Promise<Set<string>> {
  // The relative prefix prevents a leading colon in a filename from becoming pathspec magic.
  const stdin = [...paths].map(path => `./${path}\0`).join("");
  const { code, stdout, stderr } = await git(["check-ignore", "--no-index", "--stdin", "-z", "--verbose", "--non-matching"], { stdin, exact: true });
  const fields = gitPaths(stdout);
  if ((code !== 0 && code !== 1) || stderr !== "" || fields.length !== paths.size * 4) {
    throw new Error("The source ignore check could not be verified");
  }
  const ignored = new Set<string>();
  const remaining = new Set(paths);
  let matched = false;
  for (let i = 0; i < fields.length; i += 4) {
    const [file, line, pattern, input] = fields.slice(i, i + 4);
    const path = input.slice(2);
    if (!input.startsWith("./") || !remaining.delete(path) ||
        (pattern === "" ? file !== "" || line !== "" : file === "" || !/^[1-9]\d*$/u.test(line))) {
      throw new Error("The source ignore response does not match its inputs");
    }
    if (pattern !== "") matched = true;
    if (pattern !== "" && !pattern.startsWith("!")) ignored.add(path);
  }
  if (matched !== (code === 0)) throw new Error("The source ignore status does not match its response");
  return ignored;
}

/** Read identities without traversing symlinks or junctions. */
function pathIds(stage: OwnedDir, path: string): { id: NodeId; leaf: boolean }[] {
  const parts = path.replace(/\/$/u, "").split("/");
  if (parts.some(part => part === "" || part === "." || part === "..") ||
      (process.platform === "win32" && !isRecordFilePath(parts.join("/")))) throw new Error("Invalid Git status path");
  const ids: { id: NodeId; leaf: boolean }[] = [];
  let current = stage.path;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const stat = lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) break;
    ids.push({ id: `${stat.dev}:${stat.ino}`, leaf: index === parts.length - 1 });
    if (!stat.isDirectory()) break;
  }
  return ids;
}

const seedPath = (seed: SeedIdentity): string => seed.kind === "link" ? `${seed.path}/` : seed.path;

export async function stageWorktreeChanges(stage: OwnedDir, evidence: SeedEvidence, git: GitOutput, sourceGit: SourceGit): Promise<WorktreeSeedFailure[]> {
  const seeds = new Map(evidence.entries.map(seed => [seed.id, seed.kind]));
  // Enumerate worktree changes without staging them. NUL delimiters preserve Git's exact path spelling.
  const candidates = gitPaths(await git(["ls-files", "--others", "--modified", "--deleted", "--exclude-standard", "--deduplicate", "-z"], { exact: true }));
  const deleted = new Set(gitPaths(await git(["diff-files", "--diff-filter=D", ...DIFF_PATHS], { exact: true })));
  const staged = gitPaths(await git(["diff", "--cached", ...DIFF_PATHS, "HEAD"], { exact: true }));
  const paths = new Set([...candidates, ...staged]);
  const ignored = await sourceIgnored(new Set([...paths, ...evidence.entries.map(seedPath)]), sourceGit);
  stage.check();

  // Git can report a different Unicode spelling without matching it on stdin.
  // Resolve aliases only for seed locations Git still confirms are ignored.
  const ignoredLocations = new Set<NodeId>();
  for (const seed of evidence.entries) {
    if (!ignored.has(seedPath(seed))) continue;
    const entry = pathIds(stage, seed.path).at(-1);
    if (entry?.leaf) ignoredLocations.add(entry.id);
  }
  const excluded = new Set<string>();
  const failures: WorktreeSeedFailure[] = [];
  for (const path of paths) {
    const ids = pathIds(stage, path);
    const isSeed = ids.some(({ id, leaf }) => seeds.get(id) === "link" || (leaf && seeds.has(id)));
    if (isSeed) {
      excluded.add(path);
    } else if (ignored.has(path) || ids.some(({ id }) => ignoredLocations.has(id))) {
      excluded.add(path);
      failures.push({ kind: "output", code: "seed-location-output-omitted", path });
    }
  }
  const reset = staged.filter(path => excluded.has(path));
  const remove: string[] = [];
  const add: string[] = [];
  for (const path of candidates) {
    if (excluded.has(path)) continue;
    if (deleted.has(path)) remove.push(path);
    else add.push(path);
  }
  if (reset.length) await git(["reset", "-q", "HEAD", ...PATHSPEC_FILE], { stdin: literalSpecs(reset) });
  // A deleted file may have become a directory. Remove its exact index entry without recursively adding that directory.
  if (remove.length) await git(["update-index", "--force-remove", "-z", "--stdin"], { stdin: remove.map(path => `${path}\0`).join("") });
  if (add.length) await git(["add", "-A", ...PATHSPEC_FILE], { stdin: literalSpecs(add) });
  return failures;
}
